import cron from "node-cron"
import type { ScheduledTask as CronTask } from "node-cron"
import { listWorkflows, getWorkflow } from "./workflows"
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

interface TaskEntry {
	task: CronTask
	schedule: string
	taskId: string
}

const tasks = new Map<string, TaskEntry>()
const running = new Set<string>()
let started = false
let syncing: Promise<void> | null = null
let pumping: Promise<void> | null = null
let pumpingStartedAt: number | null = null
let looseSchedulerTimer: NodeJS.Timeout | null = null

const LOOSE_SCHEDULER_INTERVAL_MS = 60_000

function workflowCronTaskId(workflowId: string): string {
	return `workflow:${workflowId}:cron`
}

function workflowStaleTaskId(workflowId: string): string {
	return `workflow:${workflowId}:stale`
}

function isWorkflowScheduleTaskId(taskId: string): boolean {
	return taskId.startsWith("workflow:") && (taskId.endsWith(":cron") || taskId.endsWith(":stale"))
}

function cronTaskPolicy() {
	return { runWhen: "immediate", priority: 0, source: "workflow.schedule" }
}

function cronTaskTrigger(schedule: string) {
	return { type: "cron", schedule }
}

function staleTaskPolicy(policy: WorkflowSchedulePolicy) {
	return {
		runWhen: policy.runWhen ?? "idle",
		priority: policy.priority ?? 0,
		source: "workflow.schedulePolicy",
	}
}

function staleTaskTrigger(policy: WorkflowSchedulePolicy) {
	return { type: "stale_after", seconds: policy.staleAfterSeconds ?? 0 }
}

function staleAfterSeconds(workflow: Workflow): number {
	return workflow.schedulePolicy?.staleAfterSeconds ?? 0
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

function isWorkflowTaskStillEnabled(workflow: Workflow | null, taskId: string): boolean {
	if (!workflow?.enabled) return false
	if (taskId === workflowCronTaskId(workflow.id)) return Boolean(workflow.schedule)
	if (taskId === workflowStaleTaskId(workflow.id)) return staleAfterSeconds(workflow) > 0
	return false
}

function isWorkflowWorkItemRunnable(workflow: Workflow | null, taskId: string): workflow is Workflow {
	if (!workflow) return false
	if (isWorkflowQueueTaskId(taskId)) return true
	return isWorkflowTaskStillEnabled(workflow, taskId)
}

function reconcileRunningWork() {
	if (running.size === 0) return
	const activeWorkflowIds = new Set(getAppHandle().listRunningWorkItems().map((item) => item.workflowId))
	for (const workflowId of running) {
		if (!activeWorkflowIds.has(workflowId)) {
			console.warn(`Scheduler cleared stale running marker for workflow ${workflowId}`)
			running.delete(workflowId)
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

async function enqueueScheduledWorkflow(workflowId: string) {
	const workflow = await getWorkflow(workflowId)
	if (!workflow || !workflow.enabled || !workflow.schedule) return

	const app = getAppHandle()
	const taskId = workflowCronTaskId(workflow.id)
	if (app.getActiveWorkItemForTask(taskId)) {
		console.warn(`Scheduled workflow ${workflow.id} skipped because a queued or running work item already exists`)
		return
	}

	const priority = 0
	const item = app.enqueueWorkItem({ taskId, workflowId: workflow.id, runAsUserId: DEFAULT_USER_ID, priority })
	app.updateScheduledTaskState(taskId, { status: "queued", lastError: null })
	console.info(`Scheduled workflow queued: ${workflow.name} (${item.id})`)
	void pumpScheduledWorkQueue()
}

async function runScheduledWorkflow(item: WorkItem) {
	const workflowId = item.workflowId
	if (running.has(workflowId)) {
		console.warn(`Scheduled workflow ${workflowId} skipped because a run is already in progress`)
		getAppHandle().finishWorkItem(item.id, "cancelled", "Workflow already running")
		return
	}
	const runningItem = getAppHandle().markWorkItemRunning(item.id)
	if (!runningItem) return
	running.add(workflowId)
	const finishRuntimeWork = beginRuntimeWork("workflow", `scheduled:${item.id}`)
	getAppHandle().updateScheduledTaskState(item.taskId, {
		status: "running",
		lastStartedAt: Date.now(),
		lastError: null,
	})

	await runWithUserContext(item.runAsUserId, async () => {
		try {
			const [workflow, settings] = await Promise.all([getWorkflow(workflowId), loadSettings()])
			if (!isWorkflowWorkItemRunnable(workflow, item.taskId)) {
				getAppHandle().finishWorkItem(item.id, "cancelled", "Workflow is no longer runnable")
				getAppHandle().updateScheduledTaskState(item.taskId, {
					status: "disabled",
					lastFinishedAt: Date.now(),
					lastError: "Workflow is no longer runnable",
				})
				return
			}
			if (!settings.defaultModel) {
				const msg = `Scheduled workflow ${workflow.name} skipped because no default model is configured`
				console.warn(msg)
				getAppHandle().finishWorkItem(item.id, "error", msg)
				markTaskFinished(item.taskId, "error", msg)
				return
			}

			const logger = startRunLog(workflowId, workflow.name)
			let status: "done" | "error" = "done"
			let error: string | null = null
			try {
				emitWorkflowActivity(logger.runId, workflow, "workflow.started", { scheduled: true, workItemId: item.id })
				for await (const event of executeWorkflow(workflow, settings, undefined, logger, item.inputs)) {
					emitWorkflowExecutionActivity(logger.runId, workflow, event, { scheduled: true, workItemId: item.id })
					if (event.type === "node:error") {
						error = `Step "${event.label}" failed: ${event.error}`
						console.error(`Scheduled workflow ${workflow.name} failed at "${event.label}": ${event.error}`)
						status = "error"
					}
				}
				emitWorkflowActivity(logger.runId, workflow, "workflow.finished", { scheduled: true, status, workItemId: item.id })
				console.info(`Scheduled workflow completed: ${workflow.name}`)
			} catch (err: unknown) {
				status = "error"
				error = err instanceof Error ? err.message : String(err)
				emitWorkflowActivity(logger.runId, workflow, "workflow.failed", { scheduled: true, error, workItemId: item.id })
				console.error(`Scheduled workflow ${workflowId} crashed:`, error)
			} finally {
				logger.finish(status)
				getAppHandle().finishWorkItem(item.id, status, error)
				markTaskFinished(item.taskId, status, error)
				const hookId = settings.postRunHook?.workflowId
				if (hookId && hookId !== workflowId) {
					setImmediate(() => fireHook(hookId, logger.runId, settings))
				}
			}
		} catch (err: unknown) {
			const msg = err instanceof Error ? err.message : String(err)
			getAppHandle().finishWorkItem(item.id, "error", msg)
			markTaskFinished(item.taskId, "error", msg)
			console.error(`Scheduled workflow ${workflowId} crashed before execution started:`, msg)
		} finally {
			running.delete(workflowId)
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

		const workflow = await getWorkflow(task.workflowId)
		if (!isWorkflowTaskStillEnabled(workflow, task.id)) {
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
		console.info(`Loose scheduled workflow queued: ${workflow?.name ?? task.workflowId} (${item.id})`)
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
	const activeIds = new Set<string>()
	const activeTaskIds = new Set<string>()

	for (const workflow of workflows) {
		if (!workflow.enabled) continue
		if (workflow.schedule) {
			activeIds.add(workflow.id)
			const taskId = workflowCronTaskId(workflow.id)
			activeTaskIds.add(taskId)

			app.upsertScheduledTask({
				id: taskId,
				workflowId: workflow.id,
				runAsUserId: DEFAULT_USER_ID,
				trigger: cronTaskTrigger(workflow.schedule),
				policy: cronTaskPolicy(),
				enabled: true,
			})

			const existing = tasks.get(workflow.id)
			if (existing) {
				if (existing.schedule !== workflow.schedule) {
					existing.task.stop()
					existing.task.destroy()
					const task = cron.schedule(workflow.schedule, () => {
						void enqueueScheduledWorkflow(workflow.id)
					})
					tasks.set(workflow.id, { task, schedule: workflow.schedule, taskId })
				}
			} else {
				const task = cron.schedule(workflow.schedule, () => {
					void enqueueScheduledWorkflow(workflow.id)
				})
				tasks.set(workflow.id, { task, schedule: workflow.schedule, taskId })
			}
		} else {
			const existing = tasks.get(workflow.id)
			if (existing) {
				existing.task.stop()
				existing.task.destroy()
				tasks.delete(workflow.id)
			}
		}

		if (staleAfterSeconds(workflow) > 0) {
			const taskId = workflowStaleTaskId(workflow.id)
			activeTaskIds.add(taskId)
			app.upsertScheduledTask({
				id: taskId,
				workflowId: workflow.id,
				runAsUserId: DEFAULT_USER_ID,
				trigger: staleTaskTrigger(workflow.schedulePolicy ?? {}),
				policy: staleTaskPolicy(workflow.schedulePolicy ?? {}),
				enabled: true,
			})
		}
	}

	for (const [workflowId, entry] of tasks.entries()) {
		if (activeIds.has(workflowId)) continue
		entry.task.stop()
		entry.task.destroy()
		tasks.delete(workflowId)
	}

	for (const task of app.listScheduledTasks()) {
		if (!isWorkflowScheduleTaskId(task.id) || activeTaskIds.has(task.id)) continue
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
