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

export type FlowStep =
	| { type: "prompt";    id: string; label: string; config: PromptStepConfig }
	| { type: "condition"; id: string; label: string; config: ConditionStepConfig; yes: FlowStep[]; no: FlowStep[] }
	| { type: "loop";      id: string; label: string; config: LoopStepConfig;      body: FlowStep[] }
	| { type: "until";     id: string; label: string; config: UntilStepConfig;     body: FlowStep[] }
	| { type: "magi";      id: string; label: string; config: MagiStepConfig }
	| { type: "shell";     id: string; label: string; config: ShellStepConfig }

export interface Workflow {
	id: string
	name: string
	schedule: string | null
	enabled: boolean
	steps: FlowStep[]
}
