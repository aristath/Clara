import { getTask } from "./definitions"
import { loadSettings } from "../core/settings"
import { startRunLog } from "../observability/run-logs"
import { fireHook } from "./post-run-hook"
import { taskContentHash } from "./hash"
import { getAppHandle, type WorkItem } from "../core/app-db"
import { runWithUserContext } from "../core/users"
import { isManualTaskScheduleId } from "./queue"
import { pumpRun } from "./runner"
import {
	acquireTaskRun,
	abortActiveTaskRun,
	listActiveTaskRuns,
	TaskAlreadyRunningError,
	taskAlreadyRunningMessage,
} from "./run-guard"

let started = false
let stopping = false
let pumping: Promise<void> | null = null
let pumpingStartedAt: number | null = null
let startPromise: Promise<void> | null = null
let lastStartError: string | null = null
const PUMP_RETRY_DELAY_MS = 5_000
function canRunQueuedWork() {
	return !stopping && getAppHandle().listRunningWorkItems().length === 0
}
async function runQueuedTask(item: WorkItem) {
	const runKey = `task:${item.taskId}`
	let releaseTaskRun: (() => void) | null = null
	const abort = new AbortController()
	try {
		releaseTaskRun = acquireTaskRun(item.taskId, {
			source: isManualTaskScheduleId(item.scheduleId) ? "manual" : "queued",
			runId: item.id,
			title: item.title ?? item.taskId,
			abort,
		})
	} catch (err) {
		if (err instanceof TaskAlreadyRunningError) {
			const msg = taskAlreadyRunningMessage(err.active)
			console.warn(`Queued ${runKey} skipped: ${msg}`)
			getAppHandle().finishWorkItem(item.id, "cancelled", msg)
			return
		}
		throw err
	}
	const runningItem = getAppHandle().markWorkItemRunning(item.id)
	if (!runningItem) {
		releaseTaskRun()
		return
	}

	await runWithUserContext(item.runAsUserId, async () => {
		try {
			const task = getTask(item.taskId)
			const settings = await loadSettings()
			if (!task) {
				getAppHandle().finishWorkItem(item.id, "cancelled", "Task is no longer runnable")
				return
			}
			if (!settings.defaultModel) {
				const msg = `Queued task ${task.name} skipped because no default model is configured`
				console.warn(msg)
				getAppHandle().finishWorkItem(item.id, "error", msg)
				return
			}

			let logger: ReturnType<typeof startRunLog> | null = null
			let status: "done" | "error" | "cancelled" = "done"
			let error: string | null = null
			try {
				const taskHash = taskContentHash(task)
				const existingTaskRun = getAppHandle().getTaskRun(item.id)
				const hasExecutionHistory =
					Boolean(existingTaskRun?.startedAt) ||
					(existingTaskRun ? getAppHandle().listTaskRunSteps(existingTaskRun.id).length > 0 : false)
				if (existingTaskRun && hasExecutionHistory && existingTaskRun.taskHash !== taskHash) {
					error = existingTaskRun.taskHash
						? "Task definition changed since this run started; cannot resume automatically"
						: "Task definition hash was not recorded before this run started; cannot resume automatically"
					status = "error"
					getAppHandle().updateTaskRun(item.id, {
						status: "failed",
						currentStepId: null,
						completedAt: Date.now(),
						error,
					})
					console.error(`Queued task ${task.name} cannot resume: ${error}`)
					return
				}

				const taskRun = existingTaskRun
					? (getAppHandle().updateTaskRun(item.id, {
							...(hasExecutionHistory ? {} : { taskHash }),
							title: item.title ?? task.name,
							error: null,
						}) ?? existingTaskRun)
					: getAppHandle().createTaskRun({
							id: item.id,
							taskId: task.id,
							taskHash,
							mode: isManualTaskScheduleId(item.scheduleId) ? "manual" : "queued",
							triggeringUserId: isManualTaskScheduleId(item.scheduleId) ? item.runAsUserId : null,
							runAsUserId: item.runAsUserId,
							title: item.title ?? task.name,
							inputs: item.inputs,
							workItemId: item.id,
						})
				logger = startRunLog(runKey, task.name, item.id)
				const runStatus = await pumpRun(
					item.id,
					task,
					settings,
					{ abort },
					logger,
					() => {
						/* no per-token side effect needed for queued runs */
					},
					{
						runMode: item.runMode,
						initialOutputs: item.inputs,
						durableTaskRunId: taskRun.id,
						ignoreAgentIdle: true,
					},
				)
				status = runStatus === "done" ? "done" : runStatus === "cancelled" ? "cancelled" : "error"
				error =
					getAppHandle().getTaskRun(taskRun.id)?.error ??
					(runStatus === "cancelled"
						? "Queued run cancelled"
						: runStatus === "error"
							? "Queued run failed"
							: null)
				if (status === "done") {
					console.info(`Queued task completed: ${task.name}`)
				} else if (status === "cancelled") {
					console.info(`Queued task cancelled: ${task.name}`)
				} else {
					console.error(`Queued task ${task.name} failed: ${error ?? "unknown error"}`)
				}
			} catch (err: unknown) {
				status = "error"
				error = err instanceof Error ? err.message : String(err)
				console.error(`Queued ${runKey} crashed:`, error)
			} finally {
				getAppHandle().finishWorkItem(item.id, status, error)
				const hookId = settings.postRunHook?.taskId
				const runLogId = logger?.runId
				if (runLogId && hookId && hookId !== task.id && !isManualTaskScheduleId(item.scheduleId)) {
					await fireHook(hookId, runLogId)
				}
			}
		} catch (err: unknown) {
			const msg = err instanceof Error ? err.message : String(err)
			getAppHandle().finishWorkItem(item.id, "error", msg)
			console.error(`Queued ${runKey} crashed before execution started:`, msg)
		} finally {
			releaseTaskRun?.()
		}
	})
}

async function pumpTaskQueue() {
	if (pumping) return pumping
	pumpingStartedAt = Date.now()
	const pump = (async () => {
		while (canRunQueuedWork()) {
			const item = getAppHandle().claimNextWorkItem()
			if (!item) return
			try {
				await runQueuedTask(item)
			} catch (err) {
				console.error(`Queued task pump: item ${item.id} crashed unexpectedly:`, err)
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
		console.error("Queued task queue pump failed:", err)
		setTimeout(() => {
			void pumpTaskQueue()
		}, PUMP_RETRY_DELAY_MS).unref?.()
	})
	return pumping
}

/** Recover explicitly requested work and resume the original durable queue. */
export async function ensureTaskQueueStarted() {
	if (stopping || started) return
	if (startPromise) return startPromise
	const p = Promise.resolve().then(() => {
		try {
			const app = getAppHandle()
			app.recoverInterruptedWorkItems()
			app.recoverInterruptedTaskRuns()
			started = true
			lastStartError = null
			void pumpTaskQueue()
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
export function wakeTaskQueue() {
	if (started && canRunQueuedWork()) void pumpTaskQueue()
}
export async function stopTaskQueue(): Promise<void> {
	stopping = true
	for (const run of listActiveTaskRuns()) abortActiveTaskRun(run.taskId)
	await Promise.allSettled([startPromise, pumping].filter((value) => value !== null))
	started = false
}
export function readTaskQueueRuntimeState() {
	return {
		started,
		starting: Boolean(startPromise),
		lastStartError,
		pumping: Boolean(pumping),
		pumpingStartedAt,
		runningTaskIds: getAppHandle()
			.listRunningWorkItems()
			.map((item) => `task:${item.taskId}`)
			.sort(),
		activeTaskRuns: listActiveTaskRuns(),
	}
}
