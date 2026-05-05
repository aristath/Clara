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

export interface PipelineStep {
	id: string
	task: string
	label?: string
	inputs?: Record<string, string>
	dependsOn?: string[]
	forEach?: string
	timeout?: number
}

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
