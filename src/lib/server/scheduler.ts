import cron from "node-cron"
import type { ScheduledTask as CronTask } from "node-cron"
import { getPipeline, listPipelines } from "./task-pipelines"
import { loadSettings } from "./settings"
import { startRunLog } from "./run-log"
import { fireHook } from "./post-run-hook"
import { getAppHandle, type ScheduledTask as AppScheduledTask, type ScheduledTaskState, type ScheduledTaskStatePatch, type WorkItem } from "./app-db"
import { DEFAULT_USER_ID, runWithUserContext } from "./user-context"
import { isAgentBusy } from "./agent-busy"
import { isPipelineQueueScheduleId } from "./pipeline-queue"
import { pumpRun } from "./run-pump"
import {
	acquirePipelineRun,
	getActivePipelineRun,
	listActivePipelineRuns,
	PipelineAlreadyRunningError,
	pipelineAlreadyRunningMessage,
} from "./pipeline-run-guard"
import type { PipelineDefinition, PipelineSchedulePolicy } from "$lib/types/task-pipeline"

interface TaskEntry {
	task: CronTask
	schedule: string
	scheduleId: string
}

type SchedulePolicy = PipelineSchedulePolicy

interface ScheduledRunnable {
	id: string
	name: string
	pipeline: PipelineDefinition
	schedule: string | null
	schedulePolicy?: SchedulePolicy
	enabled: boolean
}

const tasks = new Map<string, TaskEntry>()
const running = new Set<string>()
let started = false
let syncing: Promise<void> | null = null
let pumping: Promise<void> | null = null
let pumpingStartedAt: number | null = null
let looseSchedulerTimer: NodeJS.Timeout | null = null

const LOOSE_SCHEDULER_INTERVAL_MS = 60_000

function scheduleRunKey(id: string): string {
	return `pipeline:${id}`
}

function scheduleId(id: string, trigger: "cron" | "stale"): string {
	return `pipeline:${id}:${trigger}`
}

function parseScheduleId(scheduleId: string): { trigger: "cron" | "stale" } | null {
	if (scheduleId.startsWith("pipeline:") && scheduleId.endsWith(":cron")) return { trigger: "cron" }
	if (scheduleId.startsWith("pipeline:") && scheduleId.endsWith(":stale")) return { trigger: "stale" }
	return null
}

function isScheduleId(scheduleId: string): boolean {
	return parseScheduleId(scheduleId) !== null
}

function cronTaskPolicy() {
	return { runWhen: "immediate", priority: 0, source: "pipeline.schedule" }
}

function cronTaskTrigger(schedule: string) {
	return { type: "cron", schedule }
}

function staleTaskPolicy(policy: SchedulePolicy) {
	return {
		runWhen: policy.runWhen ?? "idle",
		priority: policy.priority ?? 0,
		source: "pipeline.schedulePolicy",
	}
}

function staleTaskTrigger(policy: SchedulePolicy) {
	return { type: "stale_after", seconds: policy.staleAfterSeconds ?? 0 }
}

function staleAfterSeconds(definition: Pick<PipelineDefinition, "schedulePolicy">): number {
	return definition.schedulePolicy?.staleAfterSeconds ?? 0
}

function taskPriority(task: AppScheduledTask): number {
	if (typeof task.policy === "object" && task.policy && "priority" in task.policy && typeof task.policy.priority === "number") {
		return task.policy.priority
	}
	return 0
}

function taskRunWhen(task: AppScheduledTask): "idle" | "immediate" {
	if (typeof task.policy === "object" && task.policy && "runWhen" in task.policy && task.policy.runWhen === "immediate") {
		return "immediate"
	}
	return "idle"
}

function taskStaleAfterSeconds(task: AppScheduledTask): number {
	if (typeof task.trigger === "object" && task.trigger && "type" in task.trigger && task.trigger.type === "stale_after") {
		const seconds = "seconds" in task.trigger ? task.trigger.seconds : 0
		return typeof seconds === "number" && Number.isFinite(seconds) ? Math.max(0, Math.floor(seconds)) : 0
	}
	return 0
}

function pipelineToScheduledRunnable(pipeline: PipelineDefinition): ScheduledRunnable {
	return {
		id: pipeline.id,
		name: pipeline.name,
		pipeline,
		schedule: pipeline.schedule,
		schedulePolicy: pipeline.schedulePolicy,
		enabled: pipeline.enabled,
	}
}

function loadScheduledRunnable(id: string): ScheduledRunnable | null {
	const pipeline = getPipeline(id)
	return pipeline ? pipelineToScheduledRunnable(pipeline) : null
}

function isScheduledRunnableScheduleStillEnabled(runnable: ScheduledRunnable | null, scheduleId: string): runnable is ScheduledRunnable {
	if (!runnable?.enabled) return false
	const parsed = parseScheduleId(scheduleId)
	if (!parsed) return false
	if (parsed.trigger === "cron") return Boolean(runnable.schedule)
	if (parsed.trigger === "stale") return staleAfterSeconds(runnable) > 0
	return false
}

async function loadRunnableForWorkItem(item: WorkItem): Promise<ScheduledRunnable | null> {
	return loadScheduledRunnable(item.pipelineId)
}

function isRunnableWorkItemRunnable(runnable: ScheduledRunnable | null, scheduleId: string): runnable is ScheduledRunnable {
	if (!runnable) return false
	if (isPipelineQueueScheduleId(scheduleId)) return true
	return isScheduledRunnableScheduleStillEnabled(runnable, scheduleId)
}

function workItemRunKey(item: Pick<WorkItem, "pipelineId">): string {
	return scheduleRunKey(item.pipelineId)
}

function reconcileRunningWork() {
	if (running.size === 0) return
	const activeRunKeys = new Set(getAppHandle().listRunningWorkItems().map(workItemRunKey))
	for (const runKey of running) {
		if (!activeRunKeys.has(runKey)) {
			console.warn(`Scheduler cleared stale running marker for ${runKey}`)
			running.delete(runKey)
		}
	}
}

function resetStalePumpIfIdle() {
	if (!pumping) return
	reconcileRunningWork()
	if (running.size > 0) return
	if (getAppHandle().listRunningWorkItems().length > 0) return
	console.warn("Scheduler cleared a stale queue pump")
	pumping = null
	pumpingStartedAt = null
}

function canRunQueuedWork() {
	reconcileRunningWork()
	return running.size === 0
}

function canQueueIdleWork() {
	return canRunQueuedWork() && !isAgentBusy()
}

function isPipelineAlreadyRunning(pipelineId: string): boolean {
	return running.has(scheduleRunKey(pipelineId)) || getActivePipelineRun(pipelineId) !== null
}

function nextStaleEligibility(scheduleId: string, status: "done" | "error", failures: number, now: number): number | null {
	const task = getAppHandle().getScheduledTask(scheduleId)
	const seconds = task ? taskStaleAfterSeconds(task) : 0
	if (seconds <= 0) return null
	if (status === "done") return now + seconds * 1000
	const backoffMs = Math.min(60 * 60 * 1000, 60_000 * 2 ** Math.max(0, failures - 1))
	return now + backoffMs
}

function consecutiveFailures(scheduleId: string): number {
	const state = getAppHandle().getScheduledTaskState(scheduleId) as ScheduledTaskState | null
	return state?.consecutiveFailures ?? 0
}

function markScheduleFinished(scheduleId: string, status: "done" | "error", error: string | null, now = Date.now()) {
	const failures = status === "done" ? 0 : consecutiveFailures(scheduleId) + 1
	const patch: ScheduledTaskStatePatch = {
		lastFinishedAt: now,
		consecutiveFailures: failures,
		lastError: error,
	}
	const active = getAppHandle().getActiveWorkItemForSchedule(scheduleId)
	patch.status = active ? (active.status === "running" ? "running" : "queued") : "idle"
	if (status === "done") patch.lastSuccessAt = now
	const nextEligibleAt = nextStaleEligibility(scheduleId, status, failures, now)
	if (nextEligibleAt !== null) patch.nextEligibleAt = nextEligibleAt
	getAppHandle().updateScheduledTaskState(scheduleId, patch, now)
}

async function enqueueScheduledCron(id: string) {
	const runnable = loadScheduledRunnable(id)
	if (!runnable || !runnable.enabled || !runnable.schedule) return
	if (isPipelineAlreadyRunning(id)) {
		console.warn(`Scheduled pipeline ${id} skipped because another instance is already running`)
		return
	}

	const app = getAppHandle()
	const cronScheduleId = scheduleId(id, "cron")
	if (app.getActiveWorkItemForSchedule(cronScheduleId)) {
		console.warn(`Scheduled pipeline ${id} skipped because a queued or running work item already exists`)
		return
	}

	const item = app.enqueueWorkItem({ scheduleId: cronScheduleId, pipelineId: id, runAsUserId: DEFAULT_USER_ID, priority: 0 })
	app.updateScheduledTaskState(cronScheduleId, { status: "queued", lastError: null })
	console.info(`Scheduled pipeline queued: ${runnable.name} (${item.id})`)
	void pumpScheduledWorkQueue()
}

async function runScheduledPipeline(item: WorkItem) {
	const runKey = workItemRunKey(item)
	if (running.has(runKey)) {
		console.warn(`Scheduled ${runKey} skipped because a run is already in progress`)
		getAppHandle().finishWorkItem(item.id, "cancelled", "Scheduled target already running")
		return
	}
	let releasePipelineRun: (() => void) | null = null
	try {
		releasePipelineRun = acquirePipelineRun(item.pipelineId, {
			source: "scheduled",
			runId: item.id,
			title: item.title ?? item.pipelineId,
		})
	} catch (err) {
		if (err instanceof PipelineAlreadyRunningError) {
			const msg = pipelineAlreadyRunningMessage(err.active)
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
		releasePipelineRun()
		return
	}
	running.add(runKey)
	getAppHandle().updateScheduledTaskState(item.scheduleId, {
		status: "running",
		lastStartedAt: Date.now(),
		lastError: null,
	})

	await runWithUserContext(item.runAsUserId, async () => {
		try {
			const [runnable, settings] = await Promise.all([loadRunnableForWorkItem(item), loadSettings()])
			if (!isRunnableWorkItemRunnable(runnable, item.scheduleId)) {
				getAppHandle().finishWorkItem(item.id, "cancelled", "Pipeline is no longer runnable")
				getAppHandle().updateScheduledTaskState(item.scheduleId, {
					status: "disabled",
					lastFinishedAt: Date.now(),
					lastError: "Pipeline is no longer runnable",
				})
				return
			}
			const pipeline = runnable.pipeline
			if (!settings.defaultModel) {
				const msg = `Scheduled pipeline ${pipeline.name} skipped because no default model is configured`
				console.warn(msg)
				getAppHandle().finishWorkItem(item.id, "error", msg)
				markScheduleFinished(item.scheduleId, "error", msg)
				return
			}

			const logger = startRunLog(runKey, pipeline.name, item.id)
			let status: "done" | "error" = "done"
			let error: string | null = null
			try {
				const taskRun = getAppHandle().createTaskRun({
					id: item.id,
					taskId: pipeline.id,
					mode: isPipelineQueueScheduleId(item.scheduleId) ? "queued" : "scheduled",
					triggeringUserId: null,
					runAsUserId: item.runAsUserId,
					title: item.title ?? pipeline.name,
					inputs: item.inputs,
					workItemId: item.id,
				})
				const runStatus = await pumpRun(
					runKey,
					pipeline,
					settings,
					{ abort: new AbortController() },
					logger,
					() => {},
					{
						runMode: "balanced",
						initialOutputs: item.inputs,
						durableTaskRunId: taskRun.id,
					},
				)
				status = runStatus === "done" ? "done" : "error"
				error = getAppHandle().getTaskRun(taskRun.id)?.error
					?? (runStatus === "cancelled" ? "Scheduled run cancelled" : runStatus === "error" ? "Scheduled run failed" : null)
				if (status === "done") {
					console.info(`Scheduled pipeline completed: ${pipeline.name}`)
				} else {
					console.error(`Scheduled pipeline ${pipeline.name} failed: ${error ?? "unknown error"}`)
				}
			} catch (err: unknown) {
				status = "error"
				error = err instanceof Error ? err.message : String(err)
				console.error(`Scheduled ${runKey} crashed:`, error)
			} finally {
				getAppHandle().finishWorkItem(item.id, status, error)
				markScheduleFinished(item.scheduleId, status, error)
				const hookId = settings.postRunHook?.pipelineId
				if (hookId && hookId !== pipeline.id) {
					setImmediate(() => fireHook(hookId, logger.runId, settings))
				}
			}
		} catch (err: unknown) {
			const msg = err instanceof Error ? err.message : String(err)
			getAppHandle().finishWorkItem(item.id, "error", msg)
			markScheduleFinished(item.scheduleId, "error", msg)
			console.error(`Scheduled ${runKey} crashed before execution started:`, msg)
		} finally {
			running.delete(runKey)
			releasePipelineRun?.()
		}
	})
}

async function pumpScheduledWorkQueue() {
	resetStalePumpIfIdle()
	if (pumping) return pumping
	pumpingStartedAt = Date.now()
	const pump = (async () => {
		while (canRunQueuedWork()) {
			const item = getAppHandle().claimNextWorkItem()
			if (!item) return
			await runScheduledPipeline(item)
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
		console.error("Scheduled pipeline queue pump failed:", err)
	})
	return pumping
}

function recoverInterruptedRuntimeWork() {
	const app = getAppHandle()
	const recovered = app.recoverInterruptedWorkItems()
	for (const item of recovered) {
		markScheduleFinished(item.scheduleId, "error", "Process restarted before this scheduled work finished")
	}
	app.recoverInterruptedTaskRuns()
}

async function evaluateLooseSchedules() {
	await syncScheduler()

	const app = getAppHandle()
	const now = Date.now()
	for (const task of app.listScheduledTasks()) {
		if (!task.enabled || taskStaleAfterSeconds(task) <= 0) continue
		if (taskRunWhen(task) === "idle" && !canQueueIdleWork()) continue
		if (isPipelineAlreadyRunning(task.pipelineId)) continue
		if (app.getActiveWorkItemForSchedule(task.id)) continue

		const state = app.ensureScheduledTaskState(task.id, now)
		if (state.status === "disabled" || state.status === "queued" || state.status === "running") continue
		const nextEligibleAt = state.consecutiveFailures > 0 && state.nextEligibleAt
			? state.nextEligibleAt
			: (state.lastSuccessAt ?? 0) + taskStaleAfterSeconds(task) * 1000
		if (nextEligibleAt > now) continue

		const runnable = parseScheduleId(task.id) ? loadScheduledRunnable(task.pipelineId) : null
		if (!isScheduledRunnableScheduleStillEnabled(runnable, task.id)) {
			app.setScheduledTaskEnabled(task.id, false)
			continue
		}

		const item = app.enqueueWorkItem({
			scheduleId: task.id,
			pipelineId: task.pipelineId,
			runAsUserId: task.runAsUserId,
			priority: taskPriority(task),
			eligibleAt: now,
		}, now)
		app.updateScheduledTaskState(task.id, { status: "queued", lastError: null }, now)
		console.info(`Loose scheduled pipeline queued: ${runnable.name} (${item.id})`)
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

async function syncTasks() {
	const app = getAppHandle()
	const pipelines = listPipelines()
	const activeCronKeys = new Set<string>()
	const activeTaskIds = new Set<string>()

	function syncDefinition(definition: PipelineDefinition) {
		const runKey = scheduleRunKey(definition.id)
		if (!definition.enabled) {
			const existing = tasks.get(runKey)
			if (existing) {
				existing.task.stop()
				existing.task.destroy()
				tasks.delete(runKey)
			}
			return
		}

		if (definition.schedule) {
			activeCronKeys.add(runKey)
			const cronScheduleId = scheduleId(definition.id, "cron")
			activeTaskIds.add(cronScheduleId)

			app.upsertScheduledTask({
				id: cronScheduleId,
				pipelineId: definition.id,
				runAsUserId: DEFAULT_USER_ID,
				trigger: cronTaskTrigger(definition.schedule),
				policy: cronTaskPolicy(),
				enabled: true,
			})

			const existing = tasks.get(runKey)
			if (existing) {
				if (existing.schedule !== definition.schedule) {
					existing.task.stop()
					existing.task.destroy()
					const task = cron.schedule(definition.schedule, () => {
						void enqueueScheduledCron(definition.id)
					})
					tasks.set(runKey, { task, schedule: definition.schedule, scheduleId: cronScheduleId })
				}
			} else {
				const task = cron.schedule(definition.schedule, () => {
					void enqueueScheduledCron(definition.id)
				})
				tasks.set(runKey, { task, schedule: definition.schedule, scheduleId: cronScheduleId })
			}
		} else {
			const existing = tasks.get(runKey)
			if (existing) {
				existing.task.stop()
				existing.task.destroy()
				tasks.delete(runKey)
			}
		}

		if (staleAfterSeconds(definition) > 0) {
			const staleScheduleId = scheduleId(definition.id, "stale")
			activeTaskIds.add(staleScheduleId)
			app.upsertScheduledTask({
				id: staleScheduleId,
				pipelineId: definition.id,
				runAsUserId: DEFAULT_USER_ID,
				trigger: staleTaskTrigger(definition.schedulePolicy ?? {}),
				policy: staleTaskPolicy(definition.schedulePolicy ?? {}),
				enabled: true,
			})
		}
	}

	for (const pipeline of pipelines) syncDefinition(pipeline)

	for (const [runKey, entry] of tasks.entries()) {
		if (activeCronKeys.has(runKey)) continue
		entry.task.stop()
		entry.task.destroy()
		tasks.delete(runKey)
	}

	for (const task of app.listScheduledTasks()) {
		if (!isScheduleId(task.id) || activeTaskIds.has(task.id)) continue
		app.setScheduledTaskEnabled(task.id, false)
	}
}

export async function syncScheduler() {
	if (!syncing) {
		syncing = syncTasks().finally(() => {
			syncing = null
		})
	}
	return syncing
}

export async function ensureSchedulerStarted() {
	if (started) return
	started = true
	recoverInterruptedRuntimeWork()
	await syncScheduler()
	ensureLooseSchedulerTimer()
	void evaluateLooseSchedules()
	void pumpScheduledWorkQueue()
}

export function wakeScheduler() {
	if (!started) return
	if (canRunQueuedWork()) void pumpScheduledWorkQueue()
}

export function readSchedulerRuntimeState() {
	return {
		started,
		syncing: Boolean(syncing),
		pumping: Boolean(pumping),
		pumpingStartedAt,
		runningPipelineIds: [...running].sort(),
		activePipelineRuns: listActivePipelineRuns(),
		looseSchedulerTimer: Boolean(looseSchedulerTimer),
	}
}
