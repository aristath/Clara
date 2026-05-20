export type StepOutputType = "text" | "json"
export type StepType = "prompt" | "magi" | "shell" | "tool"
export type StepResumePolicy = "auto" | "idempotent" | "non_resumable"

export type StepConfig =
	| { prompt: string; outputType?: StepOutputType }
	| { command: string; cwd?: string; outputType?: StepOutputType }
	| { tool: string; args?: Record<string, unknown>; outputType?: StepOutputType }

export interface TaskSchedulePolicy {
	staleAfterSeconds?: number
	runWhen?: "idle" | "immediate"
	priority?: number
}

export interface TaskStepBase {
	id: string
	label?: string
	dependsOn?: string[]
	timeout?: number
	resumePolicy?: StepResumePolicy
	idempotencyKey?: string
}

export interface TaskInlineStep extends TaskStepBase {
	type: "prompt" | "magi" | "shell" | "tool"
	config: StepConfig
}

export interface TaskConditionStep extends TaskStepBase {
	type: "condition"
	question: string
	yes: TaskStep[]
	no: TaskStep[]
}

export interface TaskLoopStep extends TaskStepBase {
	type: "loop"
	stepId?: string
	itemsFrom?: string
	parseAs: "lines" | "json-array"
	concurrency?: number
	body: TaskStep[]
}

export interface TaskUntilStep extends TaskStepBase {
	type: "until"
	condition?: string
	stopStepId?: string
	stopPath?: string
	stopEquals?: string | number | boolean | null
	maxIterations: number
	body: TaskStep[]
}

export type TaskStep =
	| TaskInlineStep
	| TaskConditionStep
	| TaskLoopStep
	| TaskUntilStep

export interface TaskDefinition {
	id: string
	name: string
	description?: string
	tags?: string[]
	enabled: boolean
	schedule: string | null
	statePath?: string
	schedulePolicy?: TaskSchedulePolicy
	steps: TaskStep[]
	invalid?: false
}

export type InvalidTaskDefinition = Omit<TaskDefinition, "invalid"> & {
	invalid: true
	error: string
	source: "core" | "user"
}

export type TaskDefinitionEntry = TaskDefinition | InvalidTaskDefinition

export interface DefinitionLintResult {
	ok: boolean
	errors: string[]
	warnings: string[]
}
