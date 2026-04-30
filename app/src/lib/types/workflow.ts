export interface PromptStepConfig {
	prompt: string
	databases?: string[]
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
	databases?: string[]
	outputType?: "text" | "json"
}

export type FlowStep =
	| { type: "prompt";    id: string; label: string; config: PromptStepConfig }
	| { type: "condition"; id: string; label: string; config: ConditionStepConfig; yes: FlowStep[]; no: FlowStep[] }
	| { type: "loop";      id: string; label: string; config: LoopStepConfig;      body: FlowStep[] }
	| { type: "until";     id: string; label: string; config: UntilStepConfig;     body: FlowStep[] }
	| { type: "magi";      id: string; label: string; config: MagiStepConfig }

export interface Workflow {
	id: string
	name: string
	schedule: string | null
	enabled: boolean
	steps: FlowStep[]
	createdAt: string
	updatedAt: string
}
