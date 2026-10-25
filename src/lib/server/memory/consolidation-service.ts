import { loadProfiles, runWithUserContext, currentUserId } from "../core/users"
import { loadSettings } from "../core/settings"
import { listAgentWork, onAgentWorkChange } from "../core/agent-busy"
import { onChatMessageFinalized } from "../chat/file-store"
import { isInternalSessionMetadata } from "../chat/internal-sessions"
import { SYSTEM_NOTIFICATIONS_SESSION_ID } from "../notifications/constants"
import { acquireSubconcious } from "../integrations/subconcious-admission"
import { llmString } from "../llm/strings"
import { markdownMemoryEnabled, markdownMemoryEngine } from "./markdown-config"
import { memoryJudge } from "./consolidation-judge"
import { memorySplitter } from "./splitting"
import { splitMemoryCapture } from "./splitting-capture"
import { processMemoryCapture } from "./consolidation"
import { memoryLock, readConsolidation, writeConsolidation, recoverConsolidation } from "./consolidation-ledger"

const busy = () => listAgentWork().some((work) => work.kind !== "inner")
class WaitingForIdle extends Error {}
export class MemoryConsolidator {
	private abort = new AbortController()
	private running?: Promise<void>
	private idleSince: number
	private wasBusy: boolean
	private unsubscribe: (() => void)[]
	constructor(
		private readonly foregroundBusy = busy,
		private readonly clock = Date.now,
		private readonly idleMs = 5 * 60 * 1000,
	) {
		this.idleSince = clock()
		this.wasBusy = foregroundBusy()
		this.unsubscribe = [
			onAgentWorkChange(() => this.observeActivity()),
			onChatMessageFinalized((store, id) => {
				const chat = store.read(id)
				if (
					chat &&
					id !== SYSTEM_NOTIFICATIONS_SESSION_ID &&
					!isInternalSessionMetadata(JSON.stringify(chat.metadata.meta))
				)
					this.idleSince = this.clock()
			}),
		]
	}
	private observeActivity() {
		const active = this.foregroundBusy()
		if (active || this.wasBusy) this.idleSince = this.clock()
		this.wasBusy = active
	}
	private canStart(now = this.clock()) {
		this.observeActivity()
		return !this.abort.signal.aborted && !this.wasBusy && now - this.idleSince >= this.idleMs
	}
	tick(now = this.clock()): Promise<void> {
		if (this.running) return this.running
		if (!this.canStart(now)) return Promise.resolve()
		this.running = this.process(now).finally(() => {
			this.running = undefined
		})
		return this.running
	}
	private async process(now: number): Promise<void> {
		const profiles = [...new Set([currentUserId(), "clara", ...(await loadProfiles()).map((p) => p.id)])]
		for (const owner of profiles) {
			if (!this.canStart()) return
			const processed = await runWithUserContext(owner, async () => {
				const settings = await loadSettings()
				if (!markdownMemoryEnabled(settings)) return false
				const engine = markdownMemoryEngine(settings)
				await memoryLock(engine.root, () => recoverConsolidation(engine))
				const next = Object.entries(readConsolidation(engine.root).pending).find(
					([, job]) => job.owner === owner && job.retryAt <= now,
				)
				if (!next) return false
				const [id, job] = next
				const guard = () => {
					if (!this.canStart()) throw new WaitingForIdle()
				}
				const request = async <T>(
					run: (current: typeof settings, signal: AbortSignal) => Promise<T>,
				): Promise<T> => {
					guard()
					const release = await acquireSubconcious(true, this.abort.signal)
					try {
						guard()
						const current = await loadSettings()
						if (!markdownMemoryEnabled(current) || markdownMemoryEngine(current).root !== engine.root)
							throw new Error("Memory configuration changed")
						guard()
						// Foreground activity pauses the next request, never the one already in flight.
						return await run(current, this.abort.signal)
					} finally {
						release()
					}
				}
				try {
					if (job.stage === "unconsolidated") {
						await processMemoryCapture(
							settings,
							id,
							this.abort.signal,
							(existing, incoming) =>
								request((current, signal) => memoryJudge(current)(existing, incoming, signal)),
							guard,
						)
					} else {
						await splitMemoryCapture(
							settings,
							id,
							(memory) =>
								request((current, signal) =>
									memorySplitter(
										current,
										current.memoryStore?.splittingPrompt?.trim()
											? current.memoryStore.splittingPrompt
											: llmString("memory.splitting"),
									)(memory, signal),
								),
							this.abort.signal,
						)
					}
				} catch (error) {
					if (!this.abort.signal.aborted)
						await memoryLock(engine.root, async () => {
							const ledger = readConsolidation(engine.root)
							try {
								await engine.raw("get", { id })
							} catch (missing) {
								if (
									missing &&
									typeof missing === "object" &&
									"code" in missing &&
									missing.code === "not_found"
								) {
									delete ledger.pending[id]
									writeConsolidation(engine.root, ledger)
									return
								}
								throw missing
							}
							if (ledger.pending[id]) {
								ledger.pending[id].retryAt = error instanceof WaitingForIdle ? 0 : this.clock() + 60000
								ledger.pending[id].error = "Processing deferred; the memory remains stored."
								writeConsolidation(engine.root, ledger)
							}
						})
				}
				return true
			})
			if (processed) return
		}
	}
	async stop(): Promise<void> {
		for (const unsubscribe of this.unsubscribe.splice(0)) unsubscribe()
		this.abort.abort()
		await this.running
	}
}
let service: { worker: MemoryConsolidator; timer: ReturnType<typeof setInterval> } | undefined
export function startMemoryConsolidation(): void {
	if (service) return
	const worker = new MemoryConsolidator()
	const timer = setInterval(() => {
		void worker.tick().catch(() => console.warn("Memory processing deferred; captures remain stored"))
	}, 5000)
	timer.unref()
	service = { worker, timer }
}
export async function stopMemoryConsolidation(): Promise<void> {
	const active = service
	service = undefined
	if (active) {
		clearInterval(active.timer)
		await active.worker.stop()
	}
}
