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

/** Current-catalogue recall for exactly the source messages selected for context. */
export async function loadRecollections(
	sessionId: string,
	settings: Settings,
	files = chatStore(),
	messageIds?: ReadonlySet<number>,
	options: { signal?: AbortSignal; embedder?: MessageEmbedder } = {},
): Promise<Map<number, Recollection[]>> {
	const result = new Map<number, Recollection[]>(),
		config = memoryContextFromSettings(settings)
	if (!config.enabled) return result
	const chat = files.read(sessionId)
	if (!chat) return result
	const internal =
		isInternalSessionMetadata(JSON.stringify(chat.metadata.meta)) &&
		!isInnerThoughtMetadata(JSON.stringify(chat.metadata.meta))
	const messages = chat.messages
		.filter(
			(m) =>
				m.state === "final" &&
				(!messageIds || messageIds.has(m.id)) &&
				!(internal && m.role === "user") &&
				config[m.role].limit > 0 &&
				recallText(m) &&
				!isContinuation(recallText(m)),
		)
		.reverse()
	if (!messages.length) return result
	const signal = AbortSignal.any([
		AbortSignal.timeout(Math.max(60000, config.timeoutMs)),
		...(options.signal ? [options.signal] : []),
	])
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
	const latest = new Map(files.read(sessionId)?.messages.map((m) => [m.id, recallSource(m)]))
	const candidates: { memory: Recollection; minScore: number }[] = []
	const groups: { id: number; start: number; memories: Recollection[] }[] = []
	for (const [i, message] of messages.entries()) {
		if (latest.get(message.id) !== recallSource(message)) continue
		const start = candidates.length
		const memories = found.results[i].items.flatMap((hit) => {
			const doc = docs.get(hit.id)
			if (!doc) return []
			const memory = { id: doc.record.id, hash: doc.hash, score: hit.score ?? 0, content: memoryText(doc.record) }
			candidates.push({ memory, minScore: config[message.role].minScore })
			return [memory]
		})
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
