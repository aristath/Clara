export type TaskOutputType = "text" | "json"
export type TaskType = "prompt" | "magi" | "shell"

export type TaskConfig =
	| { prompt: string; outputType?: TaskOutputType }
	| { command: string; cwd?: string }

export interface TaskDefinition {
	id: string
	name: string
	description?: string
	type: TaskType
	timeout: number
	config: TaskConfig
}

export interface PipelineSchedulePolicy {
	staleAfterSeconds?: number
	runWhen?: "idle" | "immediate"
	priority?: number
}

export interface PipelineStepBase {
	id: string
	label?: string
	dependsOn?: string[]
	timeout?: number
}

export interface PipelineTaskStep extends PipelineStepBase {
	type?: "task"
	task: string
	inputs?: Record<string, string>
	forEach?: string
}

export interface PipelineInlineStep extends PipelineStepBase {
	type: "prompt" | "magi" | "shell"
	config: TaskConfig
}

export interface PipelineConditionStep extends PipelineStepBase {
	type: "condition"
	question: string
	yes: PipelineStep[]
	no: PipelineStep[]
}

export interface PipelineLoopStep extends PipelineStepBase {
	type: "loop"
	stepId: string
	parseAs: "lines" | "json-array"
	concurrency?: number
	body: PipelineStep[]
}

export interface PipelineUntilStep extends PipelineStepBase {
	type: "until"
	condition: string
	maxIterations: number
	body: PipelineStep[]
}

export type PipelineStep =
	| PipelineTaskStep
	| PipelineInlineStep
	| PipelineConditionStep
	| PipelineLoopStep
	| PipelineUntilStep

export interface PipelineDefinition {
	id: string
	name: string
	description?: string
	enabled: boolean
	schedule: string | null
	schedulePolicy?: PipelineSchedulePolicy
	steps: PipelineStep[]
}

export interface DefinitionLintResult {
	ok: boolean
	errors: string[]
	warnings: string[]
}
