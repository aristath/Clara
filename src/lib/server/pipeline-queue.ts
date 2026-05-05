import { getAppHandle, type AppHandle, type WorkItem } from "./app-db"
import { currentUserId } from "./user-context"
import { getPipelineByName } from "./task-pipelines"

export function pipelineQueueTaskId(pipelineId: string): string {
	return `pipeline:${pipelineId}:queue`
}

export function isPipelineQueueTaskId(taskId: string): boolean {
	return taskId.startsWith("pipeline:") && taskId.endsWith(":queue")
}

export interface EnqueuePipelineInput {
	pipeline: string
	inputs?: Record<string, string>
	title?: string | null
	dedupeKey?: string | null
	priority?: number
	eligibleAt?: number
	runAsUserId?: string
}

export async function enqueuePipelineRun(
	input: EnqueuePipelineInput,
	now = Date.now(),
	app: AppHandle = getAppHandle(),
): Promise<WorkItem> {
	const pipeline = getPipelineByName(input.pipeline, app)
	if (!pipeline) throw new Error(`Pipeline "${input.pipeline}" not found`)
	const runAsUserId = input.runAsUserId ?? currentUserId()
	const taskId = pipelineQueueTaskId(pipeline.id)
	app.upsertScheduledTask({
		id: taskId,
		pipelineId: pipeline.id,
		runAsUserId,
		trigger: { type: "queued_pipeline" },
		policy: { runWhen: "idle", priority: input.priority ?? 0, source: "enqueue_pipeline" },
		enabled: true,
	}, now)
	const item = app.enqueueWorkItem({
		taskId,
		pipelineId: pipeline.id,
		runAsUserId,
		title: input.title ?? pipeline.name,
		inputs: input.inputs,
		dedupeKey: input.dedupeKey,
		priority: input.priority,
		eligibleAt: input.eligibleAt,
	}, now)
	app.updateScheduledTaskState(taskId, { status: "queued", lastError: null }, now)
	return item
}
