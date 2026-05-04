export interface PromptStepConfig {
	prompt: string
	outputType?: "text" | "json"
}

export interface ConditionStepConfig {
	question: string
}

export interface LoopStepConfig {
	stepId: string
	parseAs: "lines" | "json-array"
	concurrency?: number
}

export interface UntilStepConfig {
	condition: string
	maxIterations: number
}

export interface MagiStepConfig {
	prompt: string
	outputType?: "text" | "json"
}

export interface ShellStepConfig {
	command: string
	cwd?: string
	timeout?: number
}

export interface WorkflowSchedulePolicy {
	staleAfterSeconds?: number
	runWhen?: "idle" | "immediate"
	priority?: number
}

/**
 * `timeout` (default 0): maximum wall-clock seconds for the whole step,
 * including prompts, tool calls, nested workflows, and branch/body execution.
 * A value of 0 means no step-level limit.
 *
 * `retrospective` (default false): when true, the executor writes per-step
 * log files for that step's tool trail and fires the retrospective workflow
 * inline after the step finishes. When false the step produces no logs at
 * all — logs exist only to feed retrospectives.
 */
export interface FlowStepBase {
	id: string
	label: string
	retrospective?: boolean
	timeout?: number
}

export type FlowStep =
	| (FlowStepBase & { type: "prompt";    config: PromptStepConfig })
	| (FlowStepBase & { type: "condition"; config: ConditionStepConfig; yes: FlowStep[]; no: FlowStep[] })
	| (FlowStepBase & { type: "loop";      config: LoopStepConfig;      body: FlowStep[] })
	| (FlowStepBase & { type: "until";     config: UntilStepConfig;     body: FlowStep[] })
	| (FlowStepBase & { type: "magi";      config: MagiStepConfig })
	| (FlowStepBase & { type: "shell";     config: ShellStepConfig })

export interface Workflow {
	id: string
	name: string
	schedule: string | null
	schedulePolicy?: WorkflowSchedulePolicy
	enabled: boolean
	steps: FlowStep[]
}
