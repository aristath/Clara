import { getAppHandle, type AppHandle, type WorkItem, type WorkItemRunMode } from "../core/app-db"
import { GLOBAL_TASK_USER_ID } from "../core/paths"
import { getTaskByName } from "../tasks/definitions"

function taskQueueScheduleId(taskId: string): string {
	return `task:${taskId}:queue`
}

function manualTaskScheduleId(taskId: string): string {
	return `task:${taskId}:manual`
}

export function isTaskQueueScheduleId(scheduleId: string): boolean {
	return scheduleId.startsWith("task:") && scheduleId.endsWith(":queue")
}

export function isManualTaskScheduleId(scheduleId: string): boolean {
	return scheduleId.startsWith("task:") && scheduleId.endsWith(":manual")
}

export interface EnqueueTaskInput {
	task: string
	inputs?: Record<string, string>
	title?: string | null
	dedupeKey?: string | null
	priority?: number
	runAsUserId?: string
}

export interface EnqueueManualTaskInput {
	id: string
	taskId: string
	taskName: string
	runAsUserId: string
	inputs?: Record<string, string>
	priority?: number
	runMode?: WorkItemRunMode
}

export function enqueueManualTaskRun(
	input: EnqueueManualTaskInput,
	now = Date.now(),
	app: AppHandle = getAppHandle(),
): WorkItem {
	const scheduleId = manualTaskScheduleId(input.taskId)
	const item = app.enqueueWorkItem(
		{
			id: input.id,
			scheduleId,
			taskId: input.taskId,
			runAsUserId: input.runAsUserId,
			title: input.taskName,
			inputs: input.inputs,
			priority: input.priority,
			eligibleAt: now,
			runMode: input.runMode,
		},
		now,
	)
	return item
}

export function enqueueTaskRun(
	input: EnqueueTaskInput,
	now = Date.now(),
	app: AppHandle = getAppHandle(),
): Promise<WorkItem> {
	const task = getTaskByName(input.task)
	if (!task) throw new Error(`Task "${input.task}" not found`)
	const runAsUserId = input.runAsUserId ?? GLOBAL_TASK_USER_ID
	const scheduleId = taskQueueScheduleId(task.id)
	const item = app.enqueueWorkItem(
		{
			scheduleId,
			taskId: task.id,
			runAsUserId,
			title: input.title ?? task.name,
			inputs: input.inputs,
			dedupeKey: input.dedupeKey,
			priority: input.priority,
			eligibleAt: now,
		},
		now,
	)
	return Promise.resolve(item)
}
