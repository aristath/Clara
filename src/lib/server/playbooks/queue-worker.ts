import { interpretationCall } from "./interpretation-engine"
import { persistPlaybookChange } from "./runtime-files/files"
import { RuntimeShutdownError } from "../core/shutdown"
import { getPlaybook } from "./definitions"
import { loadSettings } from "../core/settings"
import { playbookContentHash } from "./hash"
import { getAppHandle, type WorkItem } from "../core/app-store"
import { runWithUserContext } from "../core/users"
import { isManualPlaybookScheduleId } from "./queue"
import { pumpRun } from "./runner"
import {
	acquirePlaybookRun,
	abortAllPlaybookRuns,
	listActivePlaybookRuns,
	PlaybookAlreadyRunningError,
	playbookAlreadyRunningMessage,
} from "./run-guard"

interface QueueState {
	started: boolean
	stopping: boolean
	starting: boolean
	pumping: boolean
	pumpingStartedAt: number | null
	lastStartError: string | null
}
let state: QueueState | undefined
let pumping: Promise<void> | null = null
let startPromise: Promise<void> | null = null
const shutdown = new AbortController()
let retryDelay = 5000
function queue(op: string, fields: Record<string, unknown> = {}) {
	const reply = interpretationCall<{ state: QueueState; command: string; retryDelay: number }>("queue-state", [
		state,
		{ op, now: Date.now(), shutdown: shutdown.signal.aborted, ...fields },
	])
	state = reply.state
	retryDelay = reply.retryDelay
	return reply
}
function retryPump() {
	if (!shutdown.signal.aborted) setTimeout(() => wakePlaybookQueue(), retryDelay).unref?.()
}
async function runQueuedPlaybook(item: WorkItem) {
	const runKey = `playbook:${item.playbookId}`
	let releasePlaybookRun: (() => void) | null = null
	const abort = new AbortController()
	try {
		releasePlaybookRun = acquirePlaybookRun(item.playbookId, {
			source: isManualPlaybookScheduleId(item.scheduleId) ? "manual" : "queued",
			runId: item.id,
			title: item.title ?? item.playbookId,
			abort,
		})
	} catch (err) {
		if (err instanceof PlaybookAlreadyRunningError) {
			const msg = playbookAlreadyRunningMessage(err.active)
			console.warn(`Queued ${runKey} skipped: ${msg}`)
			getAppHandle().finishWorkItem(item.id, "cancelled", msg)
			return
		}
		throw err
	}
	const runningItem = await persistPlaybookChange(() => getAppHandle().markWorkItemRunning(item.id))
	if (!runningItem) {
		releasePlaybookRun()
		return
	}

	await runWithUserContext(item.runAsUserId, async () => {
		try {
			const playbook = getPlaybook(item.playbookId)
			const settings = await loadSettings()
			let status: "done" | "error" | "cancelled" = "done"
			let error: string | null = null
			try {
				const prepared = await persistPlaybookChange(() =>
					getAppHandle().prepareQueuedExecution(
						item.id,
						playbook
							? {
									id: playbook.id,
									name: playbook.name,
									...(settings.defaultModel ? { hash: playbookContentHash(playbook) } : {}),
								}
							: null,
						settings.defaultModel,
					),
				)
				const playbookRun = prepared?.run
				if (!playbook || !playbookRun) {
					if (prepared?.error && playbook) {
						if (settings.defaultModel)
							console.error(`Queued playbook ${playbook.name} cannot resume: ${prepared.error}`)
						else console.warn(prepared.error)
					}
					return
				}

				const runStatus = await pumpRun(
					item.id,
					playbook,
					settings,
					{ abort },
					() => {
						/* no per-token side effect needed for queued runs */
					},
					{
						reasoningEffort: playbookRun.reasoningEffort,
						initialOutputs: item.inputs,
						durablePlaybookRunId: playbookRun.id,
						ignoreAgentIdle: true,
					},
				)
				status = runStatus === "done" ? "done" : runStatus === "cancelled" ? "cancelled" : "error"
			} catch (err: unknown) {
				status = "error"
				error = err instanceof Error ? err.message : String(err)
				console.error(`Queued ${runKey} crashed:`, error)
			} finally {
				if (!(abort.signal.reason instanceof RuntimeShutdownError)) {
					const finished = await persistPlaybookChange(() =>
						error !== null
							? getAppHandle().finishWorkItem(item.id, status, error)
							: getAppHandle().finishQueuedExecution(item.id, status),
					)
					if (finished && playbook) {
						if (status === "done") console.info(`Queued playbook completed: ${playbook.name}`)
						else if (status === "cancelled") console.info(`Queued playbook cancelled: ${playbook.name}`)
						else
							console.error(
								`Queued playbook ${playbook.name} failed: ${finished.error ?? "unknown error"}`,
							)
					}
				}
			}
		} catch (err: unknown) {
			const msg = err instanceof Error ? err.message : String(err)
			getAppHandle().finishWorkItem(item.id, "error", msg)
			console.error(`Queued ${runKey} crashed before execution started:`, msg)
		} finally {
			releasePlaybookRun?.()
		}
	})
}

function pumpPlaybookQueue() {
	if (pumping) return pumping
	if (queue("pump").command !== "claim") return Promise.resolve()
	const work = (async () => {
		while (queue("poll").command === "claim") {
			const { item, busy } = await persistPlaybookChange(() => getAppHandle().claimQueuedExecution())
			if (!item) {
				if (!busy) retryPump()
				return
			}
			try {
				await runQueuedPlaybook(item)
			} catch (err) {
				console.error(`Queued playbook pump: item ${item.id} crashed unexpectedly:`, err)
			}
		}
	})()
	const clearPump = async () => {
		if (pumping === pump) {
			await persistPlaybookChange(() => queue("pump-end"))
			pumping = null
		}
	}
	const pump = work.then(clearPump, async (err: unknown) => {
		await clearPump()
		console.error("Queued playbook queue pump failed:", err)
		retryPump()
	})
	pumping = pump
	return pumping
}

/** Recover explicitly requested work and resume the original durable queue. */
export async function ensurePlaybookQueueStarted() {
	if (shutdown.signal.aborted || state?.started) return
	if (startPromise) return startPromise
	const p = Promise.resolve().then(async () => {
		if ((await persistPlaybookChange(() => queue("start"))).command !== "recover") return
		try {
			const app = getAppHandle()
			await persistPlaybookChange(() => app.recoverInterruptedWorkItems())
			await persistPlaybookChange(() => app.recoverInterruptedPlaybookRuns())
			await persistPlaybookChange(() => queue("recovered"))
			wakePlaybookQueue()
		} catch (err) {
			await persistPlaybookChange(() =>
				queue("start-error", { error: err instanceof Error ? err.message : String(err) }),
			)
			throw err
		}
	})
	startPromise = p
	try {
		await p
	} finally {
		if (startPromise === p) startPromise = null
	}
}
export function wakePlaybookQueue() {
	if (shutdown.signal.aborted) return
	try {
		if (queue("wake").command === "pump") void pumpPlaybookQueue()
	} catch (error) {
		console.error("Queued playbook wake retained for reconnect:", error)
		retryPump()
	}
}
export async function stopPlaybookQueue(): Promise<void> {
	const reason = new RuntimeShutdownError()
	shutdown.abort(reason)
	abortAllPlaybookRuns(reason)
	await persistPlaybookChange(() => queue("stop"))
	await Promise.allSettled([startPromise, pumping].filter((value) => value !== null))
	await persistPlaybookChange(() => queue("stopped"))
}
export function readPlaybookQueueRuntimeState() {
	const runtime = queue("read").state
	return {
		started: runtime.started,
		starting: Boolean(startPromise),
		lastStartError: runtime.lastStartError,
		pumping: runtime.pumping,
		pumpingStartedAt: runtime.pumpingStartedAt,
		runningPlaybookIds: getAppHandle()
			.listRunningWorkItems()
			.map((item) => `playbook:${item.playbookId}`)
			.sort(),
		activePlaybookRuns: listActivePlaybookRuns(),
	}
}
