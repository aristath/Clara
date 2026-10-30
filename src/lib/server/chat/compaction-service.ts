import { chatStore, type FileChatStore } from "./file-store"
import { getChatRun, onChatRunComplete } from "./run-state"
import { compactMessage, compactionSubconcious, type CompactionModels } from "./compaction"
import {
	compactSource,
	compactSegments,
	hasCompactableText,
	compactionFingerprint,
	readCompactRecord,
	writeCompactRecord,
} from "./compact-view"
import { loadDeviceSettings } from "../core/settings"
import { resolveChatCompaction } from "@clara/shared"
import { runWithUserContext } from "../core/users"
import { listAgentWork } from "../core/agent-busy"

/** Only explicitly opened chats and completed responses enter this queue. */
export class ChatCompactor {
	private readonly pending = new Map<
		string,
		{ store: FileChatStore; id: string; due: number; throughMessageId: number; priority: boolean }
	>()
	private readonly abort = new AbortController()
	private running?: Promise<void>
	constructor(
		private readonly models: CompactionModels,
		private readonly busy = () => listAgentWork().some((work) => work.kind !== "inner"),
		private readonly settings = () => resolveChatCompaction(loadDeviceSettings().chatCompaction),
	) {}

	schedule(store: FileChatStore, id: string, priority = true, throughMessageId?: number): void {
		// Opening a chat during a split/tool continuation must not prepare its unanswered input.
		if (
			throughMessageId === undefined &&
			runWithUserContext(store.userId, () => getChatRun(null, id))?.status === "running"
		)
			return
		const through = throughMessageId ?? store.messages(id).findLast((message) => message.role === "assistant")?.id
		if (through === undefined) return
		const key = `${store.directory}/${id}`
		if (!this.abort.signal.aborted && (priority || !this.pending.has(key)))
			this.pending.set(key, { store, id, due: 0, throughMessageId: through, priority })
	}

	tick(now = Date.now()): Promise<void> {
		if (this.running) return this.running
		if (this.abort.signal.aborted || this.busy()) return Promise.resolve()
		const ready = [...this.pending.entries()].filter(([, entry]) => entry.due <= now)
		const next = ready.find(([, entry]) => entry.priority) ?? ready[0]
		if (!next) return Promise.resolve()
		const [key, entry] = next
		entry.priority = false
		this.pending.delete(key)
		this.running = runWithUserContext(entry.store.userId, async () => {
			try {
				const settings = this.settings()
				const recipe = compactionFingerprint(settings)
				const history = entry.store.messages(entry.id)
				// A later unanswered user message is not part of this completed exchange.
				const messages = history.slice(
					0,
					history.findIndex((message) => message.id === entry.throughMessageId) + 1,
				)
				let retryAt = Infinity
				const message = messages.findLast((message) => {
					if (!hasCompactableText(compactSegments(message))) return false
					const record = readCompactRecord(entry.store.directory, entry.id, message, recipe)
					if (record?.retryAt && record.retryAt > now) retryAt = Math.min(retryAt, record.retryAt)
					return !record || (record.retryAt !== undefined && record.retryAt <= now)
				})
				if (!message) {
					if (Number.isFinite(retryAt)) this.pending.set(key, { ...entry, due: retryAt })
					return
				}
				const signal = AbortSignal.any([this.abort.signal, AbortSignal.timeout(120_000)])
				const record = await compactMessage(message, this.models, signal, now, settings)
				this.abort.signal.throwIfAborted()
				// Re-read after inference: edits, deletions, and finalization can interleave with awaits.
				const latest = entry.store.messages(entry.id).find((row) => row.id === message.id)
				if (
					latest &&
					compactSource(latest) === record.source &&
					compactionFingerprint(this.settings()) === recipe
				)
					writeCompactRecord(entry.store.directory, entry.id, record)
				if (!this.pending.has(key)) this.pending.set(key, { ...entry, due: 0 })
			} catch {
				if (!this.abort.signal.aborted) {
					console.warn(`Chat compaction deferred for ${entry.id}; source history remains available`)
					if (!this.pending.has(key)) this.pending.set(key, { ...entry, due: now + 300_000 })
				}
			}
		}).finally(() => {
			this.running = undefined
		})
		return this.running
	}

	async stop(): Promise<void> {
		this.abort.abort()
		this.pending.clear()
		await this.running
	}
}

let service:
	| {
			queue: ChatCompactor
			timer: ReturnType<typeof setInterval>
			unsubscribe: () => void
	  }
	| undefined

export function startChatCompaction(): void {
	if (service) return
	const queue = new ChatCompactor({ subconcious: compactionSubconcious })
	const unsubscribe = onChatRunComplete((run, status) => {
		if (status === "done" && run.sessionId && run.assistantMessageId > 0)
			queue.schedule(chatStore(run.userId), run.sessionId, true, run.assistantMessageId)
	})
	const timer = setInterval(() => {
		void queue.tick()
	}, 1000)
	timer.unref()
	service = { queue, timer, unsubscribe }
}

/** Opening one chat activates only its missing summaries, without delaying transcript loading. */
export function queueChatCompaction(store: FileChatStore, id: string): boolean {
	if (!service) return false
	service.queue.schedule(store, id, false)
	return true
}

export async function stopChatCompaction(): Promise<void> {
	const active = service
	if (!active) return
	service = undefined
	clearInterval(active.timer)
	active.unsubscribe()
	await active.queue.stop()
}
