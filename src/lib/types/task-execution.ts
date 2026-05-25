interface ExecutionEventScope {
	loopPath?: string
}

export type ExecutionEvent =
	| ({ type: "node:start";    id: string; label: string; summary?: string } & ExecutionEventScope)
	| ({ type: "node:waiting";  id: string; label: string; reason: string } & ExecutionEventScope)
	| ({ type: "node:token";    id: string; text: string } & ExecutionEventScope)
	| ({ type: "node:complete"; id: string; label: string; output: string } & ExecutionEventScope)
	| ({ type: "node:skip";     id: string; label: string } & ExecutionEventScope)
	| ({ type: "node:warn";     id: string; label: string; warning: string } & ExecutionEventScope)
	| ({ type: "node:error";    id: string; label: string; error: string } & ExecutionEventScope)
	| ({ type: "magi:output";   id: string; label: string; output: string } & ExecutionEventScope)
	| { type: "done" }
	| { type: "cancelled" }

export interface PromptStepConfig {
	prompt: string
	outputType?: "text" | "json"
}

export interface ConditionStepConfig {
	question: string
}

export interface LoopStepConfig {
	stepId?: string
	itemsFrom?: string
	parseAs: "lines" | "json-array"
	concurrency?: number
}

export interface UntilStepConfig {
	condition?: string
	stopStepId?: string
	stopPath?: string
	stopEquals?: string | number | boolean | null
	maxIterations: number
}

export interface ShellStepConfig {
	command: string
	cwd?: string
	timeout?: number
	outputType?: "text" | "json"
}

export interface ToolStepConfig {
	tool: string
	args?: Record<string, unknown>
	outputType?: "text" | "json"
}

export interface ExecutionStepBase {
	id: string
	label: string
	timeout?: number
	resumePolicy?: "auto" | "idempotent" | "non_resumable"
	idempotencyKey?: string
}

export type ExecutionStep =
	| (ExecutionStepBase & { type: "prompt";    config: PromptStepConfig })
	| (ExecutionStepBase & { type: "condition"; config: ConditionStepConfig; yes: ExecutionStep[]; no: ExecutionStep[] })
	| (ExecutionStepBase & { type: "loop";      config: LoopStepConfig;      body: ExecutionStep[] })
	| (ExecutionStepBase & { type: "until";     config: UntilStepConfig;     body: ExecutionStep[] })
	| (ExecutionStepBase & { type: "magi";      config: PromptStepConfig })
	| (ExecutionStepBase & { type: "shell";     config: ShellStepConfig })
	| (ExecutionStepBase & { type: "tool";      config: ToolStepConfig })

export interface ExecutionTarget {
	id: string
	name: string
	statePath?: string
	steps: ExecutionStep[]
}
