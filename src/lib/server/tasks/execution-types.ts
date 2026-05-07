import type { TaskEnqueueOpts } from "../tools/registry"

export type ExecutionEvent =
	| { type: "node:start";    id: string; label: string }
	| { type: "node:waiting";  id: string; label: string; reason: string }
	| { type: "node:token";    id: string; text: string }
	| { type: "node:complete"; id: string; label: string; output: string }
	| { type: "node:skip";     id: string; label: string }
	| { type: "node:warn";     id: string; label: string; warning: string }
	| { type: "node:error";    id: string; label: string; error: string }
	| { type: "magi:output";   id: string; label: string; output: string }
	| { type: "done" }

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

export interface ShellStepConfig {
	command: string
	cwd?: string
	timeout?: number
}

export interface ExecutionStepBase {
	id: string
	label: string
	timeout?: number
}

export type ExecutionStep =
	| (ExecutionStepBase & { type: "prompt";    config: PromptStepConfig })
	| (ExecutionStepBase & { type: "condition"; config: ConditionStepConfig; yes: ExecutionStep[]; no: ExecutionStep[] })
	| (ExecutionStepBase & { type: "loop";      config: LoopStepConfig;      body: ExecutionStep[] })
	| (ExecutionStepBase & { type: "until";     config: UntilStepConfig;     body: ExecutionStep[] })
	| (ExecutionStepBase & { type: "magi";      config: PromptStepConfig })
	| (ExecutionStepBase & { type: "shell";     config: ShellStepConfig })

export interface ExecutionTarget {
	id: string
	name: string
	steps: ExecutionStep[]
}

export interface TaskExecutionResolver {
	resolveTask(nameOrSlug: string): Promise<ExecutionTarget | null>
	enqueueTask(nameOrSlug: string, opts?: TaskEnqueueOpts): Promise<{
		id: string
		status: string
		taskId: string
		scheduleId: string
		title: string | null
		dedupeKey: string | null
	}>
}
