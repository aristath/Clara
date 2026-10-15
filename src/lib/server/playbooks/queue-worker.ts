import { persistPlaybookChange } from "./runtime-files/files"
import { RuntimeShutdownError } from "../core/shutdown"
import { getPlaybook } from "./definitions"
import { loadSettings } from "../core/settings"
import { startRunLog } from "../observability/run-logs"
import { fireHook } from "./post-run-hook"
import { playbookContentHash } from "./hash"
import { getAppHandle, type WorkItem } from "../core/app-store"
import { runWithUserContext } from "../core/users"
import { isManualPlaybookScheduleId } from "./queue"
import { pumpRun } from "./runner"
import {
	acquirePlaybookRun,
	abortActivePlaybookRun,
	listActivePlaybookRuns,
	PlaybookAlreadyRunningError,
	playbookAlreadyRunningMessage,
} from "./run-guard"

let started = false
let stopping = false
let pumping: Promise<void> | null = null
let pumpingStartedAt: number | null = null
let startPromise: Promise<void> | null = null
let lastStartError: string | null = null
const PUMP_RETRY_DELAY_MS = 5_000
function canRunQueuedWork() {
	return !stopping && !getAppHandle().hasRunningWorkItems()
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
			if (!playbook) {
				getAppHandle().finishWorkItem(item.id, "cancelled", "Playbook is no longer runnable")
				return
			}
			if (!settings.defaultModel) {
				const msg = `Queued playbook ${playbook.name} skipped because no default model is configured`
				console.warn(msg)
				getAppHandle().finishWorkItem(item.id, "error", msg)
				return
			}

			let logger: ReturnType<typeof startRunLog> | null = null
			let status: "done" | "error" | "cancelled" = "done"
			let error: string | null = null
			try {
				const playbookHash = playbookContentHash(playbook)
				const existingPlaybookRun = getAppHandle().getPlaybookRun(item.id)
				const hasExecutionHistory =
					Boolean(existingPlaybookRun?.startedAt) ||
					(existingPlaybookRun
						? getAppHandle().listPlaybookRunSteps(existingPlaybookRun.id).length > 0
						: false)
				if (existingPlaybookRun && hasExecutionHistory && existingPlaybookRun.playbookHash !== playbookHash) {
					error = existingPlaybookRun.playbookHash
						? "Playbook definition changed since this run started; cannot resume automatically"
						: "Playbook definition hash was not recorded before this run started; cannot resume automatically"
					status = "error"
					getAppHandle().updatePlaybookRun(item.id, {
						status: "failed",
						currentStepId: null,
						completedAt: Date.now(),
						error,
					})
					console.error(`Queued playbook ${playbook.name} cannot resume: ${error}`)
					return
				}

				const playbookRun = await persistPlaybookChange(() =>
					existingPlaybookRun
						? (getAppHandle().updatePlaybookRun(item.id, {
								...(hasExecutionHistory ? {} : { playbookHash, reasoningEffort: item.reasoningEffort }),
								title: item.title ?? playbook.name,
								error: null,
							}) ?? existingPlaybookRun)
						: getAppHandle().createPlaybookRun({
								id: item.id,
								playbookId: playbook.id,
								playbookHash,
								reasoningEffort: item.reasoningEffort,
								mode: isManualPlaybookScheduleId(item.scheduleId) ? "manual" : "queued",
								triggeringUserId: isManualPlaybookScheduleId(item.scheduleId) ? item.runAsUserId : null,
								runAsUserId: item.runAsUserId,
								title: item.title ?? playbook.name,
								inputs: item.inputs,
								workItemId: item.id,
							}),
				)
				logger = startRunLog(runKey, playbook.name, item.id)
				const runStatus = await pumpRun(
					item.id,
					playbook,
					settings,
					{ abort },
					logger,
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
				error =
					getAppHandle().getPlaybookRun(playbookRun.id)?.error ??
					(runStatus === "cancelled"
						? "Queued run cancelled"
						: runStatus === "error"
							? "Queued run failed"
							: null)
				if (status === "done") {
					console.info(`Queued playbook completed: ${playbook.name}`)
				} else if (status === "cancelled") {
					console.info(`Queued playbook cancelled: ${playbook.name}`)
				} else {
					console.error(`Queued playbook ${playbook.name} failed: ${error ?? "unknown error"}`)
				}
			} catch (err: unknown) {
				status = "error"
				error = err instanceof Error ? err.message : String(err)
				console.error(`Queued ${runKey} crashed:`, error)
			} finally {
				if (!(abort.signal.reason instanceof RuntimeShutdownError))
					await persistPlaybookChange(() => getAppHandle().finishWorkItem(item.id, status, error))
				const hookId = settings.postRunHook?.playbookId
				const runLogId = logger?.runId
				if (runLogId && hookId && hookId !== playbook.id && !isManualPlaybookScheduleId(item.scheduleId)) {
					await fireHook(hookId, runLogId)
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

async function pumpPlaybookQueue() {
	if (pumping) return pumping
	pumpingStartedAt = Date.now()
	const pump = (async () => {
		while (canRunQueuedWork()) {
			const item = await persistPlaybookChange(() => getAppHandle().claimNextWorkItem())
			if (!item) {
				setTimeout(() => {
					if (started && !stopping) void pumpPlaybookQueue()
				}, PUMP_RETRY_DELAY_MS).unref?.()
				return
			}
			try {
				await runQueuedPlaybook(item)
			} catch (err) {
				console.error(`Queued playbook pump: item ${item.id} crashed unexpectedly:`, err)
			}
		}
	})()
	pumping = pump
	const clearPump = () => {
		if (pumping === pump) {
			pumping = null
			pumpingStartedAt = null
		}
	}
	pump.then(clearPump, (err: unknown) => {
		clearPump()
		console.error("Queued playbook queue pump failed:", err)
		setTimeout(() => {
			void pumpPlaybookQueue()
		}, PUMP_RETRY_DELAY_MS).unref?.()
	})
	return pumping
}

/** Recover explicitly requested work and resume the original durable queue. */
export async function ensurePlaybookQueueStarted() {
	if (stopping || started) return
	if (startPromise) return startPromise
	const p = Promise.resolve().then(async () => {
		try {
			const app = getAppHandle()
			await persistPlaybookChange(() => app.recoverInterruptedWorkItems())
			await persistPlaybookChange(() => app.recoverInterruptedPlaybookRuns())
			started = true
			lastStartError = null
			void pumpPlaybookQueue()
		} catch (err) {
			lastStartError = err instanceof Error ? err.message : String(err)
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
	if (started && canRunQueuedWork()) void pumpPlaybookQueue()
}
export async function stopPlaybookQueue(): Promise<void> {
	stopping = true
	for (const run of listActivePlaybookRuns()) abortActivePlaybookRun(run.playbookId, new RuntimeShutdownError())
	await Promise.allSettled([startPromise, pumping].filter((value) => value !== null))
	started = false
}
export function readPlaybookQueueRuntimeState() {
	return {
		started,
		starting: Boolean(startPromise),
		lastStartError,
		pumping: Boolean(pumping),
		pumpingStartedAt,
		runningPlaybookIds: getAppHandle()
			.listRunningWorkItems()
			.map((item) => `playbook:${item.playbookId}`)
			.sort(),
		activePlaybookRuns: listActivePlaybookRuns(),
	}
}
