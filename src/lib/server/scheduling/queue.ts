import { getAppHandle, type AppHandle, type WorkItem } from "../core/app-db"
import { currentUserId } from "../core/users"
import { getTaskByName } from "../tasks/definitions"

export function taskQueueScheduleId(taskId: string): string {
	return `task:${taskId}:queue`
}

export function isTaskQueueScheduleId(scheduleId: string): boolean {
	return scheduleId.startsWith("task:") && scheduleId.endsWith(":queue")
}

export interface EnqueueTaskInput {
	task: string
	inputs?: Record<string, string>
	title?: string | null
	dedupeKey?: string | null
	priority?: number
	eligibleAt?: number
	runAsUserId?: string
}

export async function enqueueTaskRun(
	input: EnqueueTaskInput,
	now = Date.now(),
	app: AppHandle = getAppHandle(),
): Promise<WorkItem> {
	const task = getTaskByName(input.task)
	if (!task) throw new Error(`Task "${input.task}" not found`)
	const runAsUserId = input.runAsUserId ?? currentUserId()
	const scheduleId = taskQueueScheduleId(task.id)
	app.upsertScheduledTask({
		id: scheduleId,
		taskId: task.id,
		runAsUserId,
		trigger: { type: "queued_task" },
		policy: { runWhen: "idle", priority: input.priority ?? 0, source: "enqueue_task" },
		enabled: true,
	}, now)
	const item = app.enqueueWorkItem({
		scheduleId,
		taskId: task.id,
		runAsUserId,
		title: input.title ?? task.name,
		inputs: input.inputs,
		dedupeKey: input.dedupeKey,
		priority: input.priority,
		eligibleAt: input.eligibleAt,
	}, now)
	app.updateScheduledTaskState(scheduleId, { status: "queued", lastError: null }, now)
	return item
}
