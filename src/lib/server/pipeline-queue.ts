import { getAppHandle, type AppHandle, type WorkItem } from "./app-db"
import { currentUserId } from "./user-context"
import { getPipelineByName } from "./task-pipelines"

export function pipelineQueueTaskId(pipelineId: string): string {
	return `pipeline:${pipelineId}:queue`
}

export function isPipelineQueueScheduleId(scheduleId: string): boolean {
	return scheduleId.startsWith("pipeline:") && scheduleId.endsWith(":queue")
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
	const pipeline = getPipelineByName(input.pipeline)
	if (!pipeline) throw new Error(`Pipeline "${input.pipeline}" not found`)
	const runAsUserId = input.runAsUserId ?? currentUserId()
	const scheduleId = pipelineQueueTaskId(pipeline.id)
	app.upsertScheduledTask({
		id: scheduleId,
		pipelineId: pipeline.id,
		runAsUserId,
		trigger: { type: "queued_pipeline" },
		policy: { runWhen: "idle", priority: input.priority ?? 0, source: "enqueue_pipeline" },
		enabled: true,
	}, now)
	const item = app.enqueueWorkItem({
		scheduleId,
		pipelineId: pipeline.id,
		runAsUserId,
		title: input.title ?? pipeline.name,
		inputs: input.inputs,
		dedupeKey: input.dedupeKey,
		priority: input.priority,
		eligibleAt: input.eligibleAt,
	}, now)
	app.updateScheduledTaskState(scheduleId, { status: "queued", lastError: null }, now)
	return item
}
