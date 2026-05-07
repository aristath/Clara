export type StepOutputType = "text" | "json"
export type StepType = "prompt" | "magi" | "shell"

export type StepConfig =
	| { prompt: string; outputType?: StepOutputType }
	| { command: string; cwd?: string }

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

export interface PipelineInlineStep extends PipelineStepBase {
	type: "prompt" | "magi" | "shell"
	config: StepConfig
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
