import { getTask, listTasks } from "../tasks/definitions"
import { loadSettings } from "../core/settings"
import { startRunLog } from "../observability/run-logs"
import { fireHook } from "../tasks/post-run-hook"
import { taskContentHash } from "../tasks/hash"
import { getAppHandle, type WorkItem } from "../core/app-db"
import { GLOBAL_TASK_USER_ID } from "../core/paths"
import { runWithUserContext } from "../core/users"
import { isAgentBusy } from "../core/agent-busy"
import { isManualTaskScheduleId, isTaskQueueScheduleId } from "./queue"
import { pumpRun } from "../tasks/runner"
import {
	isScheduledRunnableScheduleStillEnabled,
	parseScheduleId,
	scheduleId,
	scheduleRunKey,
	taskPriority,
	taskRunWhen,
	taskStaleAfterSeconds,
	taskToScheduledRunnable,
	type ScheduledRunnable,
} from "./scheduler-policy"
import { markScheduleFinished, recoverInterruptedRuntimeWork } from "./scheduler-state"
import {
	acquireTaskRun,
	getActiveTaskRun,
	listActiveTaskRuns,
	TaskAlreadyRunningError,
	taskAlreadyRunningMessage,
} from "./run-guard"
import { syncScheduledTaskDefinitions, type CronTaskRegistry } from "./scheduler-sync"

const cronTasks: CronTaskRegistry = new Map()
let started = false
let syncing: Promise<void> | null = null
let pumping: Promise<void> | null = null
let pumpingStartedAt: number | null = null
let looseSchedulerTimer: NodeJS.Timeout | null = null
let startPromise: Promise<void> | null = null
let lastStartError: string | null = null

const LOOSE_SCHEDULER_INTERVAL_MS = 60_000
const PUMP_RETRY_DELAY_MS = 5_000

function loadScheduledRunnable(id: string): ScheduledRunnable | null {
	const task = getTask(id)
	return task ? taskToScheduledRunnable(task) : null
}

function loadRunnableForWorkItem(item: WorkItem): ScheduledRunnable | null {
	return loadScheduledRunnable(item.taskId)
}

function isRunnableWorkItemRunnable(
	runnable: ScheduledRunnable | null,
	scheduleId: string,
): runnable is ScheduledRunnable {
	if (!runnable) return false
	if (isTaskQueueScheduleId(scheduleId) || isManualTaskScheduleId(scheduleId)) return true
	return isScheduledRunnableScheduleStillEnabled(runnable, scheduleId)
}

function workItemRunKey(item: Pick<WorkItem, "taskId">): string {
	return scheduleRunKey(item.taskId)
}

function canRunQueuedWork() {
	return getAppHandle().listRunningWorkItems().length === 0
}

function canQueueIdleWork() {
	return canRunQueuedWork() && !isAgentBusy()
}

function isTaskAlreadyRunning(taskId: string): boolean {
	return getActiveTaskRun(taskId) !== null || getAppHandle().getActiveWorkItemForTask(taskId) !== null
}

function workItemRunMode(item: WorkItem): "manual" | "scheduled" | "queued" {
	if (isManualTaskScheduleId(item.scheduleId)) return "manual"
	if (isTaskQueueScheduleId(item.scheduleId)) return "queued"
	return "scheduled"
}

function enqueueScheduledCron(id: string): void {
	const runnable = loadScheduledRunnable(id)
	if (!runnable || !runnable.enabled || !runnable.schedule) return
	if (isTaskAlreadyRunning(id)) {
		console.warn(`Scheduled task ${id} skipped because another instance is already running`)
		return
	}

	const app = getAppHandle()
	const cronScheduleId = scheduleId(id, "cron")
	if (app.getActiveWorkItemForSchedule(cronScheduleId)) {
		console.warn(`Scheduled task ${id} skipped because a queued or running work item already exists`)
		return
	}

	const item = app.enqueueWorkItem({
		scheduleId: cronScheduleId,
		taskId: id,
		runAsUserId: GLOBAL_TASK_USER_ID,
		priority: 0,
	})
	app.updateScheduledTaskState(cronScheduleId, { status: "queued", lastError: null })
	console.info(`Scheduled task queued: ${runnable.name} (${item.id})`)
	void pumpScheduledWorkQueue()
}

async function runScheduledTask(item: WorkItem) {
	const runKey = workItemRunKey(item)
	let releaseTaskRun: (() => void) | null = null
	const abort = new AbortController()
	try {
		releaseTaskRun = acquireTaskRun(item.taskId, {
			source: "scheduled",
			runId: item.id,
			title: item.title ?? item.taskId,
			abort,
		})
	} catch (err) {
		if (err instanceof TaskAlreadyRunningError) {
			const msg = taskAlreadyRunningMessage(err.active)
			console.warn(`Scheduled ${runKey} skipped: ${msg}`)
			getAppHandle().finishWorkItem(item.id, "cancelled", msg)
			getAppHandle().updateScheduledTaskState(item.scheduleId, {
				status: "idle",
				lastError: msg,
			})
			return
		}
		throw err
	}
	const runningItem = getAppHandle().markWorkItemRunning(item.id)
	if (!runningItem) {
		releaseTaskRun()
		return
	}
	getAppHandle().updateScheduledTaskState(item.scheduleId, {
		status: "running",
		lastStartedAt: Date.now(),
		lastError: null,
	})

	await runWithUserContext(item.runAsUserId, async () => {
		try {
			const runnable = loadRunnableForWorkItem(item)
			const settings = await loadSettings()
			if (!isRunnableWorkItemRunnable(runnable, item.scheduleId)) {
				getAppHandle().finishWorkItem(item.id, "cancelled", "Task is no longer runnable")
				getAppHandle().updateScheduledTaskState(item.scheduleId, {
					status: "disabled",
					lastFinishedAt: Date.now(),
					lastError: "Task is no longer runnable",
				})
				return
			}
			const task = runnable.task
			if (!settings.defaultModel) {
				const msg = `Scheduled task ${task.name} skipped because no default model is configured`
				console.warn(msg)
				getAppHandle().finishWorkItem(item.id, "error", msg)
				markScheduleFinished(getAppHandle(), item.scheduleId, "error", msg)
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
					console.error(`Scheduled task ${task.name} cannot resume: ${error}`)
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
							mode: workItemRunMode(item),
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
						/* no per-token side effect needed for scheduled runs */
					},
					{
						runMode: item.runMode,
						initialOutputs: item.inputs,
						durableTaskRunId: taskRun.id,
						ignoreAgentIdle: isManualTaskScheduleId(item.scheduleId),
					},
				)
				status = runStatus === "done" ? "done" : runStatus === "cancelled" ? "cancelled" : "error"
				error =
					getAppHandle().getTaskRun(taskRun.id)?.error ??
					(runStatus === "cancelled"
						? "Scheduled run cancelled"
						: runStatus === "error"
							? "Scheduled run failed"
							: null)
				if (status === "done") {
					console.info(`Scheduled task completed: ${task.name}`)
				} else if (status === "cancelled") {
					console.info(`Scheduled task cancelled: ${task.name}`)
				} else {
					console.error(`Scheduled task ${task.name} failed: ${error ?? "unknown error"}`)
				}
			} catch (err: unknown) {
				status = "error"
				error = err instanceof Error ? err.message : String(err)
				console.error(`Scheduled ${runKey} crashed:`, error)
			} finally {
				getAppHandle().finishWorkItem(item.id, status, error)
				markScheduleFinished(getAppHandle(), item.scheduleId, status, error)
				const hookId = settings.postRunHook?.taskId
				const runLogId = logger?.runId
				if (runLogId && hookId && hookId !== task.id && !isManualTaskScheduleId(item.scheduleId)) {
					await fireHook(hookId, runLogId)
				}
			}
		} catch (err: unknown) {
			const msg = err instanceof Error ? err.message : String(err)
			getAppHandle().finishWorkItem(item.id, "error", msg)
			markScheduleFinished(getAppHandle(), item.scheduleId, "error", msg)
			console.error(`Scheduled ${runKey} crashed before execution started:`, msg)
		} finally {
			releaseTaskRun?.()
		}
	})
}

async function pumpScheduledWorkQueue() {
	if (pumping) return pumping
	pumpingStartedAt = Date.now()
	const pump = (async () => {
		while (canRunQueuedWork()) {
			const item = getAppHandle().claimNextWorkItem()
			if (!item) return
			try {
				await runScheduledTask(item)
			} catch (err) {
				console.error(`Scheduled task pump: item ${item.id} crashed unexpectedly:`, err)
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
		console.error("Scheduled task queue pump failed:", err)
		setTimeout(() => {
			void pumpScheduledWorkQueue()
		}, PUMP_RETRY_DELAY_MS).unref?.()
	})
	return pumping
}

async function evaluateLooseSchedules() {
	await syncScheduler()

	const app = getAppHandle()
	const now = Date.now()
	for (const task of app.listScheduledTasks()) {
		if (!task.enabled || taskStaleAfterSeconds(task) <= 0) continue
		if (taskRunWhen(task) === "idle" && !canQueueIdleWork()) continue
		if (isTaskAlreadyRunning(task.taskId)) continue
		if (app.getActiveWorkItemForSchedule(task.id)) continue

		const state = app.ensureScheduledTaskState(task.id, now)
		if (state.status === "disabled" || state.status === "queued" || state.status === "running") continue
		const nextEligibleAt =
			state.consecutiveFailures > 0 && state.nextEligibleAt
				? state.nextEligibleAt
				: (state.lastSuccessAt ?? 0) + taskStaleAfterSeconds(task) * 1000
		if (nextEligibleAt > now) continue

		const runnable = parseScheduleId(task.id) ? loadScheduledRunnable(task.taskId) : null
		if (!isScheduledRunnableScheduleStillEnabled(runnable, task.id)) {
			app.setScheduledTaskEnabled(task.id, false)
			continue
		}

		const item = app.enqueueWorkItem(
			{
				scheduleId: task.id,
				taskId: task.taskId,
				runAsUserId: task.runAsUserId,
				priority: taskPriority(task),
				eligibleAt: now,
			},
			now,
		)
		app.updateScheduledTaskState(task.id, { status: "queued", lastError: null }, now)
		console.info(`Loose scheduled task queued: ${runnable.name} (${item.id})`)
		void pumpScheduledWorkQueue()
		if (taskRunWhen(task) === "idle") return
	}
	if (canRunQueuedWork()) void pumpScheduledWorkQueue()
}

function ensureLooseSchedulerTimer() {
	if (looseSchedulerTimer) return
	looseSchedulerTimer = setInterval(() => {
		void evaluateLooseSchedules()
	}, LOOSE_SCHEDULER_INTERVAL_MS)
	looseSchedulerTimer.unref?.()
}

function syncTasks(): Promise<void> {
	syncScheduledTaskDefinitions(listTasks(), getAppHandle(), cronTasks, (id) => {
		enqueueScheduledCron(id)
	})
	return Promise.resolve()
}

export async function syncScheduler() {
	syncing ??= syncTasks().finally(() => {
		syncing = null
	})
	return syncing
}

export async function ensureSchedulerStarted() {
	if (started) return
	if (startPromise) return startPromise
	const p = (async () => {
		try {
			recoverInterruptedRuntimeWork(getAppHandle())
			await syncScheduler()
			ensureLooseSchedulerTimer()
			void evaluateLooseSchedules()
			void pumpScheduledWorkQueue()
			started = true
			lastStartError = null
		} catch (err) {
			lastStartError = err instanceof Error ? err.message : String(err)
			throw err
		}
	})()
	startPromise = p
	try {
		await p
	} finally {
		if (startPromise === p) startPromise = null
	}
}

export function wakeScheduler() {
	if (!started) return
	if (canRunQueuedWork()) void pumpScheduledWorkQueue()
}

export function readSchedulerRuntimeState() {
	return {
		started,
		starting: Boolean(startPromise),
		lastStartError,
		syncing: Boolean(syncing),
		pumping: Boolean(pumping),
		pumpingStartedAt,
		runningTaskIds: getAppHandle().listRunningWorkItems().map(workItemRunKey).sort(),
		activeTaskRuns: listActiveTaskRuns(),
		looseSchedulerTimer: Boolean(looseSchedulerTimer),
	}
}
