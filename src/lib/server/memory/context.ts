import { memoryContextFromSettings } from "@clara/shared"
import type { Settings } from "$lib/types/settings"
import { chatStore, onChatMessageFinalized, type FileChatStore } from "../chat/file-store"
import {
	relatedMemories,
	recallSource,
	recallText,
	type MemoryAssociation,
	type Recollection,
} from "../chat/related-memories"
import { runWithUserContext } from "../core/users"
import { loadSettings } from "../core/settings"
import { createMemoryStore } from "./factory"
import { normalizeMem0Config } from "./mem0/config"
import { markdownMemoryEnabled, markdownMemoryEngine, requireMarkdownMemory } from "./markdown-config"
import { memoryText } from "./records"
import { isContinuation } from "../chat/continuation"
import type { MemorySearchMatch } from "./store"

const active = new Map<string, Promise<void>>()
const scheduled = new Set<Promise<void>>()
const RETRY_MS = 300_000
const deferred = new Map<string, number>()
function scope(settings: Settings): string {
	const config = normalizeMem0Config(settings)
	return JSON.stringify([config.userId, config.collectionName])
}
interface RecallOptions {
	files?: FileChatStore
	now?: () => number
	search?: (
		text: string,
		options: { limit: number; timeoutMs: number; requireSemantic: boolean },
	) => Promise<MemorySearchMatch[]>
}

/** Drain only explicitly registered messages. Concurrent foreground/background callers join one lookup. */
export async function recallPendingMemories(
	sessionId: string,
	settings: Settings,
	options: RecallOptions = {},
): Promise<void> {
	const files = options.files ?? chatStore()
	const key = `${files.directory}/${sessionId}`
	if ((deferred.get(key) ?? 0) > (options.now ?? Date.now)()) return
	deferred.delete(key)
	const running = active.get(key)
	if (running) {
		await running
		// Another message can finalize while that lookup is settling.
		return recallPendingMemories(sessionId, settings, options)
	}
	const run = async () => {
		const config = memoryContextFromSettings(settings)
		const now = options.now ?? Date.now
		while (true) {
			const chat = files.read(sessionId)
			if (!chat) return
			const entries = relatedMemories(chat)
			const message = chat.messages.find((message) => {
				const entry = entries[message.id]
				return (
					message.state === "final" &&
					entry?.source === recallSource(message) &&
					(entry.status === "pending" || (entry.status === "failed" && (entry.retryAt ?? Infinity) <= now()))
				)
			})
			if (!message) return
			const source = recallSource(message)
			const policy = config[message.role]
			const text = recallText(message)
			let next: MemoryAssociation = {
				source,
				scope: scope(settings),
				status: "complete",
				minScore: policy.minScore,
				items: [],
			}
			try {
				if (config.enabled && policy.limit > 0 && text && !isContinuation(text)) {
					requireMarkdownMemory(settings)
					const hits = await (
						options.search ?? ((text, opts) => createMemoryStore(settings).search(text, opts))
					)(text, {
						limit: policy.limit,
						timeoutMs: config.timeoutMs,
						requireSemantic: true,
					})
					next.items = hits
						.slice(0, policy.limit)
						.flatMap((hit) =>
							typeof hit.relevance === "number" && Number.isFinite(hit.relevance)
								? [{ id: hit.id, score: hit.relevance }]
								: [],
						)
				}
			} catch {
				next = { source, scope: scope(settings), status: "failed", items: [], retryAt: now() + RETRY_MS }
			}
			// Synchronous read-modify-write after the await: never publish against changed/deleted sources.
			const latest = files.read(sessionId)
			const current = latest?.messages.find((m) => m.id === message.id)
			if (!latest || current?.state !== "final" || recallSource(current) !== source) continue
			files.update(sessionId, (chat) => {
				chat.metadata.meta.related_memories = { ...relatedMemories(chat), [message.id]: next }
			})
		}
	}
	const promise = run()
		.catch(() => {
			// Storage/backend failure never stops the conversation. Pending records survive for recovery.
			deferred.set(key, (options.now ?? Date.now)() + RETRY_MS)
			console.warn("Contextual memory recall deferred")
		})
		.finally(() => {
			active.delete(key)
		})
	active.set(key, promise)
	await promise
}

/** Re-read current text on each request; no search/backfill and no persisted memory bodies. */
export async function loadRecollections(
	sessionId: string,
	settings: Settings,
	files = chatStore(),
	messageIds?: ReadonlySet<number>,
): Promise<Map<number, Recollection[]>> {
	const result = new Map<number, Recollection[]>()
	if (!memoryContextFromSettings(settings).enabled || !markdownMemoryEnabled(settings)) return result
	try {
		const chat = files.read(sessionId)
		if (!chat) return result
		const entries = relatedMemories(chat)
		const valid = chat.messages.flatMap((message) => {
			const entry = entries[message.id]
			return (!messageIds || messageIds.has(message.id)) &&
				!isContinuation(recallText(message)) &&
				entry?.status === "complete" &&
				entry.scope === scope(settings) &&
				entry.source === recallSource(message)
				? [{ message, entry }]
				: []
		})
		const ids = [
			...new Set(
				valid.flatMap(({ entry }) =>
					entry.items.filter((item) => item.score >= (entry.minScore ?? 1)).map((item) => item.id),
				),
			),
		]
		if (!ids.length) return result
		const documents = await markdownMemoryEngine(settings).run(
			"get-many",
			{ ids },
			{ timeoutMs: memoryContextFromSettings(settings).timeoutMs },
		)
		const byId = new Map(
			documents.items.map((doc) => [
				doc.requested_id ?? doc.record.id,
				{ id: doc.record.id, content: memoryText(doc.record) },
			]),
		)
		const seen = new Set<string>()
		for (const { message, entry } of [...valid].reverse()) {
			result.set(
				message.id,
				entry.items.flatMap((item) => {
					const current = byId.get(item.id)
					if (!current || item.score < (entry.minScore ?? 1) || seen.has(current.id)) return []
					if (current.content.trim()) seen.add(current.id)
					return current.content.trim() ? [{ ...item, id: current.id, content: current.content }] : []
				}),
			)
		}
	} catch {
		console.warn("Recalled memory text unavailable")
	}
	return result
}

let unsubscribe: (() => void) | undefined
export function startMemoryRecall(): void {
	if (unsubscribe) return
	unsubscribe = onChatMessageFinalized((files, id) => {
		const work = runWithUserContext(files.userId, async () => {
			try {
				await recallPendingMemories(id, await loadSettings(), { files })
			} catch {
				console.warn("Contextual memory recall deferred")
			}
		})
		scheduled.add(work)
		void work.finally(() => scheduled.delete(work))
	})
}
export async function stopMemoryRecall(): Promise<void> {
	unsubscribe?.()
	unsubscribe = undefined
	await Promise.allSettled([...scheduled, ...active.values()])
}
