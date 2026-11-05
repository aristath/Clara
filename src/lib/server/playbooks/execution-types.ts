export type { ExecutionEvent, ExecutionStep, ExecutionTarget } from "$lib/types/playbook-execution"

export interface PlaybookExecutionResumeState {
	completedOutputs: Map<string, string>
	interruptedSteps?: Set<string>
}
