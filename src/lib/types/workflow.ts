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

/**
 * `retrospective` (default false): when true, the executor writes per-step
 * log files for that step's tool trail and fires the retrospective workflow
 * inline after the step finishes. When false the step produces no logs at
 * all — logs exist only to feed retrospectives.
 */
export type FlowStep =
	| { type: "prompt";    id: string; label: string; retrospective?: boolean; config: PromptStepConfig }
	| { type: "condition"; id: string; label: string; retrospective?: boolean; config: ConditionStepConfig; yes: FlowStep[]; no: FlowStep[] }
	| { type: "loop";      id: string; label: string; retrospective?: boolean; config: LoopStepConfig;      body: FlowStep[] }
	| { type: "until";     id: string; label: string; retrospective?: boolean; config: UntilStepConfig;     body: FlowStep[] }
	| { type: "magi";      id: string; label: string; retrospective?: boolean; config: MagiStepConfig }
	| { type: "shell";     id: string; label: string; retrospective?: boolean; config: ShellStepConfig }

export interface Workflow {
	id: string
	name: string
	schedule: string | null
	enabled: boolean
	steps: FlowStep[]
}
