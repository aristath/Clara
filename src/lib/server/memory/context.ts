import type { MarkdownChat } from "../chat/markdown"
import { isLegacyMemory } from "./active"
import { songyaQuery, songyaOwners, type SongyaRecall } from "./songya"
import { memoryContextFromSettings } from "@clara/shared"
import type { Settings } from "$lib/types/settings"
import { chatStore, onChatMessageFinalized, type FileChatStore } from "../chat/file-store"
import { recallSource, recallText, type Recollection } from "../chat/related-memories"
import { cachedMessageEmbeddings, type MessageEmbedder } from "../chat/message-embeddings"
import { isInternalSessionMetadata, isInnerThoughtMetadata } from "../chat/internal-sessions"
import { loadSettings } from "../core/settings"
import { runWithUserContext } from "../core/users"
import { markdownMemoryEngine } from "./markdown-config"
import { memoryText } from "./records"
import { isContinuation } from "../chat/continuation"
import { recallDecisions } from "./recall"

const cachedRecollection = (memory: Recollection): Recollection => ({
	...memory,
	content: memory.content.startsWith("[Cached Songya recall;")
		? memory.content
		: `[Cached Songya recall; refresh is incomplete]\n${memory.content}`,
})

function messagesForRecall(
	chat: MarkdownChat,
	config: ReturnType<typeof memoryContextFromSettings>,
	ids?: ReadonlySet<number>,
) {
	const internal =
		isInternalSessionMetadata(JSON.stringify(chat.metadata.meta)) &&
		!isInnerThoughtMetadata(JSON.stringify(chat.metadata.meta))
	return chat.messages.filter((m) => {
		if (
			m.state !== "final" ||
			(ids && !ids.has(m.id)) ||
			(internal && m.role === "user") ||
			config[m.role].limit === 0
		)
			return false
		const text = recallText(m)
		return !!text && !isContinuation(text)
	})
}

/** Current-catalogue recall for exactly the source messages selected for context. */
async function retrieveRecollections(
	sessionId: string,
	settings: Settings,
	files = chatStore(),
	messageIds?: ReadonlySet<number>,
	options: { signal?: AbortSignal; embedder?: MessageEmbedder } = {},
	previous = new Map<number, Recollection[]>(),
): Promise<Map<number, Recollection[]>> {
	const result = new Map<number, Recollection[]>(),
		config = memoryContextFromSettings(settings)
	if (!config.enabled) return result
	const chat = files.read(sessionId)
	if (!chat) return result
	const messages = messagesForRecall(chat, config, messageIds).reverse()
	if (!messages.length) return result
	const signal = AbortSignal.any([
		AbortSignal.timeout(isLegacyMemory(settings) ? Math.max(60000, config.timeoutMs) : config.timeoutMs),
		...(options.signal ? [options.signal] : []),
	])
	let batches: Recollection[][]
	if (!isLegacyMemory(settings)) {
		const found = await songyaQuery<SongyaRecall[]>(
			settings,
			"recall",
			{
				owners: songyaOwners(),
				queries: messages.map((m) => ({ text: recallText(m), limit: config[m.role].limit })),
			},
			signal,
		)
		if (found.length !== messages.length || found.some((r) => r.mode !== "semantic"))
			throw new Error("Songya semantic recall unavailable")
		batches = found.map((r, i) => {
			if (r.incomplete) {
				console.warn("Songya recall is partial", r.diagnostics)
				const current = new Set(r.items.map((item) => item.id))
				return [
					...r.items,
					...(previous.get(messages[i].id) ?? [])
						.filter((item) => !current.has(item.id))
						.map(cachedRecollection),
				]
			}
			return r.items
		})
	} else {
		const vectors = await cachedMessageEmbeddings(
			files.directory,
			sessionId,
			messages,
			settings,
			() => files.read(sessionId),
			signal,
			options.embedder,
		)
		const engine = markdownMemoryEngine(settings)
		const found = await engine.run(
			"search-many",
			{
				queries: messages.map((m) => ({
					text: recallText(m),
					vectors: vectors.get(m.id),
					mode: "semantic",
					limit: config[m.role].limit,
				})),
			},
			{ signal, timeoutMs: Math.max(60000, config.timeoutMs) },
		)
		if (found.results.some((r) => r.mode !== "semantic" || r.degraded?.length))
			throw new Error("Semantic memory recall unavailable")
		const docs = new Map(found.documents.map((d) => [d.record.id, d]))
		batches = found.results.map((r) =>
			r.items.flatMap((hit) => {
				const doc = docs.get(hit.id)
				return doc
					? [{ id: doc.record.id, hash: doc.hash, score: hit.score ?? 0, content: memoryText(doc.record) }]
					: []
			}),
		)
	}
	const queried = new Set(messages.map((m) => m.id))
	const latest = new Map(
		files
			.read(sessionId)
			?.messages.filter((m) => queried.has(m.id))
			.map((m) => [m.id, recallSource(m)]),
	)
	const candidates: { memory: Recollection; minScore: number }[] = []
	const groups: { id: number; start: number; memories: Recollection[] }[] = []
	for (const [i, message] of messages.entries()) {
		if (latest.get(message.id) !== recallSource(message)) continue
		const start = candidates.length
		const memories = batches[i].slice(0, config[message.role].limit)
		for (const memory of memories) candidates.push({ memory, minScore: config[message.role].minScore })
		groups.push({ id: message.id, start, memories })
	}
	const decisions = recallDecisions(candidates, new Set())
	for (const group of groups)
		result.set(
			group.id,
			group.memories.filter((_, index) => decisions[group.start + index] === "included"),
		)
	return result
}

const recentRecall = new Map<string, { sources: Map<number, string>; memories: Map<number, Recollection[]> }>()
export async function loadRecollections(
	sessionId: string,
	settings: Settings,
	files = chatStore(),
	messageIds?: ReadonlySet<number>,
	options: { signal?: AbortSignal; embedder?: MessageEmbedder } = {},
): Promise<Map<number, Recollection[]>> {
	if (isLegacyMemory(settings)) return retrieveRecollections(sessionId, settings, files, messageIds, options)
	const key = `${files.directory}/${sessionId}/${JSON.stringify([songyaOwners(), settings.mcpServers?.find((s) => s.name === "songya")])}`
	const old = recentRecall.get(key)
	const config = memoryContextFromSettings(settings)
	if (!config.enabled) return new Map()
	const chat = files.read(sessionId)
	const sources = new Map(
		chat?.messages
			.filter((m) => (!messageIds || messageIds.has(m.id)) && config[m.role].limit > 0)
			.map((m) => [m.id, recallSource(m)]),
	)
	const retained = () => {
		const current = files.read(sessionId)
		const eligible = new Map(
			current
				? messagesForRecall(current, config, messageIds)
						.filter((m) => old?.memories.has(m.id))
						.map((m) => [m.id, m])
				: [],
		)
		return new Map(
			[...(old?.memories ?? [])].flatMap(([id, memories]) => {
				const message = eligible.get(id)
				if (!message || (messageIds && !messageIds.has(id)) || recallSource(message) !== old?.sources.get(id))
					return []
				return [
					[
						id,
						memories
							.slice(0, config[message.role].limit)
							.filter((m) => m.score >= config[message.role].minScore),
					],
				] as [number, Recollection[]][]
			}),
		)
	}
	const previous = retained()
	try {
		const memories = await retrieveRecollections(sessionId, settings, files, messageIds, options, previous)
		recentRecall.delete(key)
		recentRecall.set(key, { sources, memories })
		// Bound duplicate prose in RAM. Eviction affects only outage fallback, never stored memories.
		if (recentRecall.size > 32) recentRecall.delete(recentRecall.keys().next().value!)
		return memories
	} catch (error) {
		if (options.signal?.aborted) throw error
		console.warn("Songya recall unavailable; retaining available context", error)
		return new Map([...retained()].map(([id, memories]) => [id, memories.map(cachedRecollection)]))
	}
}

const preparing = new Map<string, Promise<void>>()
/** Opening/finalizing a chat warms its selected context. Nothing is written to its transcript. */
export function prepareChatRecall(sessionId: string, files: FileChatStore = chatStore()): Promise<void> {
	const key = `${files.directory}/${sessionId}`,
		existing = preparing.get(key)
	if (existing) return existing
	const chat = files.read(sessionId)
	if (
		!chat ||
		(isInternalSessionMetadata(JSON.stringify(chat.metadata.meta)) &&
			!isInnerThoughtMetadata(JSON.stringify(chat.metadata.meta)))
	)
		return Promise.resolve()
	const task = runWithUserContext(files.userId, async () => {
		const settings = await loadSettings()
		if (!memoryContextFromSettings(settings).enabled) return
		const { prepareChatExecutionContext } = await import("../chat/context")
		const context = await prepareChatExecutionContext({
			sessionId,
			messages: [],
			signal: new AbortController().signal,
			retrieveMemories: true,
		})
		await context.mcpLease.release()
	}).finally(() => {
		if (preparing.get(key) === task) preparing.delete(key)
	})
	preparing.set(key, task)
	return task
}
let unsubscribe: (() => void) | undefined
export function startMemoryRecall(): void {
	if (unsubscribe) return
	unsubscribe = onChatMessageFinalized((files, id) => {
		void prepareChatRecall(id, files).catch(() =>
			console.warn("Chat memory preparation failed; the next request can retry"),
		)
	})
}
export async function stopMemoryRecall(): Promise<void> {
	unsubscribe?.()
	unsubscribe = undefined
	await Promise.allSettled(preparing.values())
}
