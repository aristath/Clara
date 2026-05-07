import type { TaskEnqueueOpts } from "../tools/registry"

export type {
	ExecutionEvent,
	ExecutionStep,
	ExecutionTarget,
} from "$lib/types/task-execution"

export interface TaskExecutionResolver {
	enqueueTask(nameOrSlug: string, opts?: TaskEnqueueOpts): Promise<{
		id: string
		status: string
		taskId: string
		scheduleId: string
		title: string | null
		dedupeKey: string | null
	}>
}

export interface TaskExecutionResumeState {
	completedOutputs: Map<string, string>
}
