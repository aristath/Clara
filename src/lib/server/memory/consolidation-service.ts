import { loadProfiles, runWithUserContext, currentUserId } from "../core/users"
import { loadSettings } from "../core/settings"
import { listAgentWork, onAgentWorkChange } from "../core/agent-busy"
import { onChatMessageFinalized } from "../chat/file-store"
import { isInternalSessionMetadata } from "../chat/internal-sessions"
import { SYSTEM_NOTIFICATIONS_SESSION_ID } from "../notifications/constants"
import { trackSubconciousInference } from "../integrations/subconcious-activity"
import { markdownMemoryEngine } from "./markdown-config"
import { processMemoryCapture, type RevisionDraftCache } from "./consolidation"
import { memoryReviser } from "./revision-model"
import { memoryOrganizer, processMemoryOrganization, type OrganizationDraftCache } from "./organization"
import { memoryLock, readConsolidation, writeConsolidation, recoverConsolidation } from "./consolidation-ledger"

const busy = () => listAgentWork().some((work) => work.kind !== "inner" && work.kind !== "review")
class WaitingForIdle extends Error {}
const organizationHours = (now: number) => {
	const hour = new Date(now).getHours()
	return hour >= 1 && hour < 6
}
export class MemoryConsolidator {
	private abort = new AbortController()
	private running?: Promise<void>
	private draft: RevisionDraftCache = {}
	private organizationDraft: OrganizationDraftCache = {}
	private organizationRetry = new Map<string, number>()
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
				const engine = markdownMemoryEngine(settings)
				await memoryLock(engine.root, () => recoverConsolidation(engine))
				const next = Object.entries(readConsolidation(engine.root).pending).find(
					([, job]) => job.owner === owner && job.retryAt <= now,
				)
				if (!next && Object.keys(readConsolidation(engine.root).pending).length) return false
				const id = next?.[0]
				if (!id && (!organizationHours(this.clock()) || (this.organizationRetry.get(engine.root) ?? 0) > now))
					return false
				let signal = this.abort.signal
				let deadline: ReturnType<typeof setTimeout> | undefined
				if (!id) {
					const pause = new AbortController()
					const end = new Date(this.clock())
					end.setHours(6, 0, 0, 0)
					signal = AbortSignal.any([signal, pause.signal])
					deadline = setTimeout(() => pause.abort(new WaitingForIdle()), end.getTime() - this.clock())
					deadline.unref()
				}
				const guard = () => {
					if (!this.canStart() || (!id && !organizationHours(this.clock()))) throw new WaitingForIdle()
				}
				const request = async <T>(
					run: (current: typeof settings, signal: AbortSignal) => Promise<T>,
				): Promise<T> => {
					guard()
					const release = trackSubconciousInference()
					try {
						guard()
						const current = await loadSettings()
						if (markdownMemoryEngine(current).root !== engine.root)
							throw new Error("Memory configuration changed")
						guard()
						// Foreground activity pauses the next request, never the one already in flight.
						return await run(current, signal)
					} finally {
						release()
					}
				}
				try {
					if (!id) {
						return await processMemoryOrganization(
							settings,
							signal,
							(input, proposed, _signal, contextWindow, publish, state) =>
								request((current, signal) =>
									memoryOrganizer(current)(input, proposed, signal, contextWindow, publish, state),
								),
							guard,
							this.organizationDraft,
							this.clock(),
						)
					}
					await processMemoryCapture(
						settings,
						id,
						signal,
						(input, proposed, _signal, contextWindow, publish, state) =>
							request((current, signal) =>
								memoryReviser(current, contextWindow)(
									input,
									proposed,
									signal,
									contextWindow,
									publish,
									state,
								),
							),
						guard,
						this.draft,
					)
				} catch (error) {
					const waiting = error instanceof WaitingForIdle || signal.reason instanceof WaitingForIdle
					if (!id) {
						if (!this.abort.signal.aborted && !waiting)
							console.warn("Memory organization deferred; current memories remain stored", error)
						const retryAt = waiting ? 0 : this.clock() + 60000
						if (this.organizationDraft.active?.root === engine.root)
							(this.organizationDraft.deferred ??= new Map()).set(
								`${engine.root}:${this.organizationDraft.active.id}`,
								retryAt,
							)
						else this.organizationRetry.set(engine.root, retryAt)
						return true
					}
					if (!this.abort.signal.aborted)
						await memoryLock(engine.root, async () => {
							const ledger = readConsolidation(engine.root)
							try {
								if (readConsolidation(engine.root).transaction?.capture !== id)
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
								ledger.pending[id].retryAt = waiting ? 0 : this.clock() + 60000
								ledger.pending[id].error = "Processing deferred; the memory remains stored."
								writeConsolidation(engine.root, ledger)
							}
						})
				} finally {
					if (deadline) clearTimeout(deadline)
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
