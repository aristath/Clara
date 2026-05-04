import { getAppHandle, type AppHandle, type WorkItem } from "./app-db"
import { currentUserId } from "./user-context"
import { getWorkflowByName } from "./workflows"

export function workflowQueueTaskId(workflowId: string): string {
	return `workflow:${workflowId}:queue`
}

export function isWorkflowQueueTaskId(taskId: string): boolean {
	return taskId.startsWith("workflow:") && taskId.endsWith(":queue")
}

export interface EnqueueWorkflowInput {
	workflow: string
	inputs?: Record<string, string>
	title?: string | null
	dedupeKey?: string | null
	priority?: number
	eligibleAt?: number
	runAsUserId?: string
}

export async function enqueueWorkflowRun(input: EnqueueWorkflowInput, now = Date.now(), app: AppHandle = getAppHandle()): Promise<WorkItem> {
	const workflow = await getWorkflowByName(input.workflow)
	if (!workflow) throw new Error(`Workflow "${input.workflow}" not found`)
	const runAsUserId = input.runAsUserId ?? currentUserId()
	const taskId = workflowQueueTaskId(workflow.id)
	app.upsertScheduledTask({
		id: taskId,
		workflowId: workflow.id,
		runAsUserId,
		trigger: { type: "queued_workflow" },
		policy: { runWhen: "idle", priority: input.priority ?? 0, source: "enqueue_workflow" },
		enabled: true,
	}, now)
	const item = app.enqueueWorkItem({
		taskId,
		workflowId: workflow.id,
		runAsUserId,
		title: input.title ?? workflow.name,
		inputs: input.inputs,
		dedupeKey: input.dedupeKey,
		priority: input.priority,
		eligibleAt: input.eligibleAt,
	}, now)
	app.updateScheduledTaskState(taskId, { status: "queued", lastError: null }, now)
	return item
}
