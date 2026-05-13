export type {
	ExecutionEvent,
	ExecutionStep,
	ExecutionTarget,
} from "$lib/types/task-execution"

export interface TaskExecutionResumeState {
	completedOutputs: Map<string, string>
}
