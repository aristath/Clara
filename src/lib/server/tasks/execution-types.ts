import type { TaskEnqueueOpts } from "../tools/registry"
import type { ExecutionTarget } from "$lib/types/task-execution"

export type {
	ExecutionEvent,
	ExecutionStep,
	ExecutionTarget,
} from "$lib/types/task-execution"

export interface TaskExecutionResolver {
	resolveTask(nameOrSlug: string): Promise<ExecutionTarget | null>
	enqueueTask(nameOrSlug: string, opts?: TaskEnqueueOpts): Promise<{
		id: string
		status: string
		taskId: string
		scheduleId: string
		title: string | null
		dedupeKey: string | null
	}>
}
