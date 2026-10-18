import { chatStore, onChatArchiveChange, type FileChatStore } from "./file-store"
import { compactMessage, compactionSlm, type CompactionModels } from "./compaction"
import { compactSource, readCompactRecord, writeCompactRecord, pruneCompactRecords } from "./compact-view"
import { LinguaWorker } from "../integrations/llmlingua"
import { loadProfiles, runWithUserContext } from "../core/users"
import { listAgentWork } from "../core/agent-busy"

/** A single process-owned queue. Missing/stale records in the archive are the durable work list. */
export class ChatCompactor {
	private readonly pending = new Map<
		string,
		{ store: FileChatStore; id: string; due: number; reconcile: boolean; priority: boolean }
	>()
	private readonly abort = new AbortController()
	private running?: Promise<void>
	constructor(
		private readonly models: CompactionModels,
		private readonly busy = () => listAgentWork().length > 0,
	) {}

	schedule(store: FileChatStore, id: string, priority = true): void {
		const key = `${store.directory}/${id}`
		if (!this.abort.signal.aborted && (priority || !this.pending.has(key)))
			this.pending.set(key, { store, id, due: 0, reconcile: true, priority })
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
				const messages = entry.store.messages(entry.id)
				if (entry.reconcile) {
					pruneCompactRecords(entry.store.directory, entry.id, messages)
					entry.reconcile = false
				}
				let retryAt = Infinity
				const message = messages.findLast((message) => {
					const record = readCompactRecord(entry.store.directory, entry.id, message)
					if (record?.retryAt && record.retryAt > now) retryAt = Math.min(retryAt, record.retryAt)
					return !record || (record.retryAt !== undefined && record.retryAt <= now)
				})
				if (!message) {
					if (Number.isFinite(retryAt)) this.pending.set(key, { ...entry, due: retryAt })
					return
				}
				const signal = AbortSignal.any([this.abort.signal, AbortSignal.timeout(120_000)])
				const record = await compactMessage(message, this.models, signal, now)
				this.abort.signal.throwIfAborted()
				// Re-read after inference: edits, deletions, and finalization can interleave with awaits.
				const latest = entry.store.messages(entry.id).find((row) => row.id === message.id)
				if (latest && compactSource(latest) === record.source)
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
			lingua: LinguaWorker
			timer: ReturnType<typeof setInterval>
			unsubscribe: () => void
			discovery: Promise<void>
	  }
	| undefined

export function startChatCompaction(): void {
	if (service || process.env.CLARA_CHAT_COMPACTION === "off") return
	const lingua = new LinguaWorker()
	const queue = new ChatCompactor({ compress: (text, signal) => lingua.compress(text, signal), slm: compactionSlm })
	const unsubscribe = onChatArchiveChange((store, id) => queue.schedule(store, id))
	const revisions = new Map<string, string>()
	let discovering = false
	const discover = async () => {
		if (discovering) return
		discovering = true
		try {
			for (const profile of await loadProfiles()) {
				if (service?.queue !== queue) break
				const store = chatStore(profile.id)
				for (const entry of store.archiveEntries()) {
					const key = `${store.directory}/${entry.id}`
					if (revisions.get(key) === entry.fingerprint) continue
					revisions.set(key, entry.fingerprint)
					queue.schedule(store, entry.id, false)
				}
			}
		} catch {
			console.warn("Chat compaction discovery deferred")
		} finally {
			discovering = false
		}
	}
	let ticks = 0
	const timer = setInterval(() => {
		void queue.tick()
		if (++ticks % 60 === 0 && service) service.discovery = discover()
	}, 1000)
	timer.unref()
	service = { queue, lingua, timer, unsubscribe, discovery: Promise.resolve() }
	service.discovery = discover()
}

export async function stopChatCompaction(): Promise<void> {
	const active = service
	if (!active) return
	service = undefined
	clearInterval(active.timer)
	active.unsubscribe()
	active.lingua.stop()
	await Promise.all([active.queue.stop(), active.discovery])
}
