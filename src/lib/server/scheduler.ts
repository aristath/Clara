import cron from "node-cron"
import type { ScheduledTask as CronTask } from "node-cron"
import { listWorkflows, getWorkflow } from "./workflows"
import { getPipeline, listPipelines, listTasks } from "./task-pipelines"
import { pipelineToWorkflow } from "./pipeline-executor"
import { loadSettings } from "./settings"
import { executeWorkflow } from "./executor"
import { startRunLog } from "./run-log"
import { fireHook } from "./post-run-hook"
import { emitWorkflowActivity, emitWorkflowExecutionActivity } from "./workflow-activity"
import { getAppHandle, type ScheduledTask as AppScheduledTask, type ScheduledTaskState, type ScheduledTaskStatePatch, type WorkItem } from "./app-db"
import { DEFAULT_USER_ID, runWithUserContext } from "./user-context"
import { beginRuntimeWork, isRuntimeIdle } from "./runtime-busy"
import { isWorkflowQueueTaskId } from "./workflow-queue"
import type { Workflow, WorkflowSchedulePolicy } from "$lib/types/workflow"
import type { PipelineDefinition, PipelineSchedulePolicy } from "$lib/types/task-pipeline"

interface TaskEntry {
	task: CronTask
	schedule: string
	taskId: string
}

type ScheduleKind = "workflow" | "pipeline"
type SchedulePolicy = WorkflowSchedulePolicy | PipelineSchedulePolicy
type SchedulableDefinition = {
	id: string
	name: string
	enabled: boolean
	schedule: string | null
	schedulePolicy?: SchedulePolicy
}

interface ScheduledRunnable {
	kind: ScheduleKind
	id: string
	name: string
	workflow: Workflow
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

function scheduleRunKey(kind: ScheduleKind, id: string): string {
	return `${kind}:${id}`
}

function scheduleTaskId(kind: ScheduleKind, id: string, trigger: "cron" | "stale"): string {
	return `${kind}:${id}:${trigger}`
}

function parseScheduleTaskId(taskId: string): { kind: ScheduleKind; trigger: "cron" | "stale" } | null {
	if (taskId.startsWith("workflow:") && taskId.endsWith(":cron")) return { kind: "workflow", trigger: "cron" }
	if (taskId.startsWith("workflow:") && taskId.endsWith(":stale")) return { kind: "workflow", trigger: "stale" }
	if (taskId.startsWith("pipeline:") && taskId.endsWith(":cron")) return { kind: "pipeline", trigger: "cron" }
	if (taskId.startsWith("pipeline:") && taskId.endsWith(":stale")) return { kind: "pipeline", trigger: "stale" }
	return null
}

function isScheduleTaskId(taskId: string): boolean {
	return parseScheduleTaskId(taskId) !== null
}

function cronTaskPolicy(kind: ScheduleKind) {
	return { runWhen: "immediate", priority: 0, source: `${kind}.schedule` }
}

function cronTaskTrigger(schedule: string) {
	return { type: "cron", schedule }
}

function staleTaskPolicy(policy: SchedulePolicy, kind: ScheduleKind) {
	return {
		runWhen: policy.runWhen ?? "idle",
		priority: policy.priority ?? 0,
		source: `${kind}.schedulePolicy`,
	}
}

function staleTaskTrigger(policy: SchedulePolicy) {
	return { type: "stale_after", seconds: policy.staleAfterSeconds ?? 0 }
}

function staleAfterSeconds(definition: SchedulableDefinition): number {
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
	const workflow = pipelineToWorkflow(pipeline, listTasks())
	return {
		kind: "pipeline",
		id: pipeline.id,
		name: pipeline.name,
		workflow,
		schedule: pipeline.schedule,
		schedulePolicy: pipeline.schedulePolicy,
		enabled: pipeline.enabled,
	}
}

async function loadScheduledRunnable(kind: ScheduleKind, id: string): Promise<ScheduledRunnable | null> {
	if (kind === "pipeline") {
		const pipeline = getPipeline(id)
		if (!pipeline) return null
		try {
			return pipelineToScheduledRunnable(pipeline)
		} catch (err: unknown) {
			console.error(`Scheduled pipeline ${id} could not be converted:`, err instanceof Error ? err.message : String(err))
			return null
		}
	}
	const workflow = await getWorkflow(id)
	if (!workflow) return null
	return {
		kind: "workflow",
		id: workflow.id,
		name: workflow.name,
		workflow,
		schedule: workflow.schedule,
		schedulePolicy: workflow.schedulePolicy,
		enabled: workflow.enabled,
	}
}

function isScheduledRunnableTaskStillEnabled(runnable: ScheduledRunnable | null, taskId: string): runnable is ScheduledRunnable {
	if (!runnable?.enabled) return false
	const parsed = parseScheduleTaskId(taskId)
	if (!parsed || parsed.kind !== runnable.kind) return false
	if (parsed.trigger === "cron") return Boolean(runnable.schedule)
	if (parsed.trigger === "stale") return staleAfterSeconds(runnable) > 0
	return false
}

async function loadRunnableForWorkItem(item: WorkItem): Promise<ScheduledRunnable | null> {
	const parsed = parseScheduleTaskId(item.taskId)
	if (!parsed) {
		const workflow = await getWorkflow(item.workflowId)
		if (!workflow) return null
		return {
			kind: "workflow",
			id: workflow.id,
			name: workflow.name,
			workflow,
			schedule: workflow.schedule,
			schedulePolicy: workflow.schedulePolicy,
			enabled: workflow.enabled,
		}
	}
	return loadScheduledRunnable(parsed.kind, item.workflowId)
}

function isRunnableWorkItemRunnable(runnable: ScheduledRunnable | null, taskId: string): runnable is ScheduledRunnable {
	if (!runnable) return false
	if (isWorkflowQueueTaskId(taskId)) return true
	return isScheduledRunnableTaskStillEnabled(runnable, taskId)
}

function workItemRunKey(item: Pick<WorkItem, "taskId" | "workflowId">): string {
	const parsed = parseScheduleTaskId(item.taskId)
	return scheduleRunKey(parsed?.kind ?? "workflow", item.workflowId)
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
	if (!isRuntimeIdle()) return
	if (getAppHandle().listRunningWorkItems().length > 0) return
	console.warn("Scheduler cleared a stale queue pump")
	pumping = null
	pumpingStartedAt = null
}

function canRunQueuedWork() {
	reconcileRunningWork()
	return running.size === 0 && isRuntimeIdle()
}

function nextStaleEligibility(taskId: string, status: "done" | "error", failures: number, now: number): number | null {
	const task = getAppHandle().getScheduledTask(taskId)
	const seconds = task ? taskStaleAfterSeconds(task) : 0
	if (seconds <= 0) return null
	if (status === "done") return now + seconds * 1000
	const backoffMs = Math.min(60 * 60 * 1000, 60_000 * 2 ** Math.max(0, failures - 1))
	return now + backoffMs
}

function consecutiveFailures(taskId: string): number {
	const state = getAppHandle().getScheduledTaskState(taskId) as ScheduledTaskState | null
	return state?.consecutiveFailures ?? 0
}

function markTaskFinished(taskId: string, status: "done" | "error", error: string | null, now = Date.now()) {
	const failures = status === "done" ? 0 : consecutiveFailures(taskId) + 1
	const patch: ScheduledTaskStatePatch = {
		lastFinishedAt: now,
		consecutiveFailures: failures,
		lastError: error,
	}
	const active = getAppHandle().getActiveWorkItemForTask(taskId)
	patch.status = active ? (active.status === "running" ? "running" : "queued") : "idle"
	if (status === "done") patch.lastSuccessAt = now
	const nextEligibleAt = nextStaleEligibility(taskId, status, failures, now)
	if (nextEligibleAt !== null) patch.nextEligibleAt = nextEligibleAt
	getAppHandle().updateScheduledTaskState(taskId, patch, now)
}

async function enqueueScheduledCron(kind: ScheduleKind, id: string) {
	const runnable = await loadScheduledRunnable(kind, id)
	if (!runnable || !runnable.enabled || !runnable.schedule) return

	const app = getAppHandle()
	const taskId = scheduleTaskId(kind, id, "cron")
	if (app.getActiveWorkItemForTask(taskId)) {
		console.warn(`Scheduled ${kind} ${id} skipped because a queued or running work item already exists`)
		return
	}

	const priority = 0
	const item = app.enqueueWorkItem({ taskId, workflowId: id, runAsUserId: DEFAULT_USER_ID, priority })
	app.updateScheduledTaskState(taskId, { status: "queued", lastError: null })
	console.info(`Scheduled ${kind} queued: ${runnable.name} (${item.id})`)
	void pumpScheduledWorkQueue()
}

async function runScheduledWorkflow(item: WorkItem) {
	const runKey = workItemRunKey(item)
	if (running.has(runKey)) {
		console.warn(`Scheduled ${runKey} skipped because a run is already in progress`)
		getAppHandle().finishWorkItem(item.id, "cancelled", "Scheduled target already running")
		return
	}
	const runningItem = getAppHandle().markWorkItemRunning(item.id)
	if (!runningItem) return
	running.add(runKey)
	const finishRuntimeWork = beginRuntimeWork("workflow", `scheduled:${item.id}`)
	getAppHandle().updateScheduledTaskState(item.taskId, {
		status: "running",
		lastStartedAt: Date.now(),
		lastError: null,
	})

	await runWithUserContext(item.runAsUserId, async () => {
		try {
			const [runnable, settings] = await Promise.all([loadRunnableForWorkItem(item), loadSettings()])
			if (!isRunnableWorkItemRunnable(runnable, item.taskId)) {
				getAppHandle().finishWorkItem(item.id, "cancelled", "Workflow is no longer runnable")
				getAppHandle().updateScheduledTaskState(item.taskId, {
					status: "disabled",
					lastFinishedAt: Date.now(),
					lastError: "Workflow is no longer runnable",
				})
				return
			}
			const workflow = runnable.workflow
			if (!settings.defaultModel) {
				const msg = `Scheduled workflow ${workflow.name} skipped because no default model is configured`
				console.warn(msg)
				getAppHandle().finishWorkItem(item.id, "error", msg)
				markTaskFinished(item.taskId, "error", msg)
				return
			}

			const logger = startRunLog(runKey, workflow.name)
			let status: "done" | "error" = "done"
			let error: string | null = null
			try {
				emitWorkflowActivity(logger.runId, workflow, "workflow.started", { scheduled: true, workItemId: item.id, kind: runnable.kind })
				for await (const event of executeWorkflow(workflow, settings, undefined, logger, item.inputs)) {
					emitWorkflowExecutionActivity(logger.runId, workflow, event, { scheduled: true, workItemId: item.id, kind: runnable.kind })
					if (event.type === "node:error") {
						error = `Step "${event.label}" failed: ${event.error}`
						console.error(`Scheduled workflow ${workflow.name} failed at "${event.label}": ${event.error}`)
						status = "error"
					}
				}
				emitWorkflowActivity(logger.runId, workflow, "workflow.finished", { scheduled: true, status, workItemId: item.id, kind: runnable.kind })
				console.info(`Scheduled ${runnable.kind} completed: ${workflow.name}`)
			} catch (err: unknown) {
				status = "error"
				error = err instanceof Error ? err.message : String(err)
				emitWorkflowActivity(logger.runId, workflow, "workflow.failed", { scheduled: true, error, workItemId: item.id, kind: runnable.kind })
				console.error(`Scheduled ${runKey} crashed:`, error)
			} finally {
				logger.finish(status)
				getAppHandle().finishWorkItem(item.id, status, error)
				markTaskFinished(item.taskId, status, error)
				const hookId = settings.postRunHook?.workflowId
				if (hookId && hookId !== workflow.id) {
					setImmediate(() => fireHook(hookId, logger.runId, settings))
				}
			}
		} catch (err: unknown) {
			const msg = err instanceof Error ? err.message : String(err)
			getAppHandle().finishWorkItem(item.id, "error", msg)
			markTaskFinished(item.taskId, "error", msg)
			console.error(`Scheduled ${runKey} crashed before execution started:`, msg)
		} finally {
			running.delete(runKey)
			finishRuntimeWork()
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
			await runScheduledWorkflow(item)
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
		console.error("Scheduled workflow queue pump failed:", err)
	})
	return pumping
}

function recoverInterruptedScheduledWork() {
	const app = getAppHandle()
	const recovered = app.recoverInterruptedWorkItems()
	for (const item of recovered) {
		markTaskFinished(item.taskId, "error", "Process restarted before this scheduled work finished")
	}
}

async function evaluateLooseSchedules() {
	await syncWorkflowScheduler()

	const app = getAppHandle()
	const now = Date.now()
	for (const task of app.listScheduledTasks()) {
		if (!task.enabled || taskStaleAfterSeconds(task) <= 0) continue
		if (taskRunWhen(task) === "idle" && !canRunQueuedWork()) continue
		if (app.getActiveWorkItemForTask(task.id)) continue

		const state = app.ensureScheduledTaskState(task.id, now)
		if (state.status === "disabled" || state.status === "queued" || state.status === "running") continue
		const nextEligibleAt = state.consecutiveFailures > 0 && state.nextEligibleAt
			? state.nextEligibleAt
			: (state.lastSuccessAt ?? 0) + taskStaleAfterSeconds(task) * 1000
		if (nextEligibleAt > now) continue

		const parsed = parseScheduleTaskId(task.id)
		const runnable = parsed ? await loadScheduledRunnable(parsed.kind, task.workflowId) : null
		if (!isScheduledRunnableTaskStillEnabled(runnable, task.id)) {
			app.setScheduledTaskEnabled(task.id, false)
			continue
		}

		const item = app.enqueueWorkItem({
			taskId: task.id,
			workflowId: task.workflowId,
			runAsUserId: task.runAsUserId,
			priority: taskPriority(task),
			eligibleAt: now,
		}, now)
		app.updateScheduledTaskState(task.id, { status: "queued", lastError: null }, now)
		console.info(`Loose scheduled ${runnable.kind} queued: ${runnable.name} (${item.id})`)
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
	const workflows = await listWorkflows()
	const pipelines = listPipelines()
	const scheduledPipelineIds = new Set(
		pipelines
			.filter((pipeline) => pipeline.enabled && (pipeline.schedule || staleAfterSeconds(pipeline) > 0))
			.map((pipeline) => pipeline.id)
	)
	const activeCronKeys = new Set<string>()
	const activeTaskIds = new Set<string>()

	function syncDefinition(kind: ScheduleKind, definition: SchedulableDefinition) {
		const runKey = scheduleRunKey(kind, definition.id)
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
			const taskId = scheduleTaskId(kind, definition.id, "cron")
			activeTaskIds.add(taskId)

			app.upsertScheduledTask({
				id: taskId,
				workflowId: definition.id,
				runAsUserId: DEFAULT_USER_ID,
				trigger: cronTaskTrigger(definition.schedule),
				policy: cronTaskPolicy(kind),
				enabled: true,
			})

			const existing = tasks.get(runKey)
			if (existing) {
				if (existing.schedule !== definition.schedule) {
					existing.task.stop()
					existing.task.destroy()
					const task = cron.schedule(definition.schedule, () => {
						void enqueueScheduledCron(kind, definition.id)
					})
					tasks.set(runKey, { task, schedule: definition.schedule, taskId })
				}
			} else {
				const task = cron.schedule(definition.schedule, () => {
					void enqueueScheduledCron(kind, definition.id)
				})
				tasks.set(runKey, { task, schedule: definition.schedule, taskId })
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
			const taskId = scheduleTaskId(kind, definition.id, "stale")
			activeTaskIds.add(taskId)
			app.upsertScheduledTask({
				id: taskId,
				workflowId: definition.id,
				runAsUserId: DEFAULT_USER_ID,
				trigger: staleTaskTrigger(definition.schedulePolicy ?? {}),
				policy: staleTaskPolicy(definition.schedulePolicy ?? {}, kind),
				enabled: true,
			})
		}
	}

	for (const workflow of workflows) {
		if (scheduledPipelineIds.has(workflow.id)) continue
		syncDefinition("workflow", workflow)
	}
	for (const pipeline of pipelines) {
		syncDefinition("pipeline", pipeline)
	}

	for (const [runKey, entry] of tasks.entries()) {
		if (activeCronKeys.has(runKey)) continue
		entry.task.stop()
		entry.task.destroy()
		tasks.delete(runKey)
	}

	for (const task of app.listScheduledTasks()) {
		if (!isScheduleTaskId(task.id) || activeTaskIds.has(task.id)) continue
		app.setScheduledTaskEnabled(task.id, false)
	}
}

export async function syncWorkflowScheduler() {
	if (!syncing) {
		syncing = syncTasks().finally(() => {
			syncing = null
		})
	}
	return syncing
}

export async function ensureWorkflowSchedulerStarted() {
	if (started) return
	started = true
	recoverInterruptedScheduledWork()
	await syncWorkflowScheduler()
	ensureLooseSchedulerTimer()
	void evaluateLooseSchedules()
	void pumpScheduledWorkQueue()
}

export function wakeWorkflowScheduler() {
	if (!started) return
	if (canRunQueuedWork()) void pumpScheduledWorkQueue()
}

export function readSchedulerRuntimeState() {
	return {
		started,
		syncing: Boolean(syncing),
		pumping: Boolean(pumping),
		pumpingStartedAt,
		runningWorkflowIds: [...running].sort(),
		looseSchedulerTimer: Boolean(looseSchedulerTimer),
	}
}
