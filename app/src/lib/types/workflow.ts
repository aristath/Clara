export type NodeType = "prompt" | "condition" | "loop"

export interface PromptNodeConfig {
	prompt: string
}

export interface ConditionNodeConfig {
	question: string
}

export interface LoopNodeConfig {
	stepId: string                     // whose output to iterate over
	parseAs: "lines" | "json-array"    // how to split the output into items
	body: {
		nodes: WorkflowNode[]
		edges: WorkflowEdge[]
	}
}

export interface WorkflowNode {
	id: string
	type: NodeType
	label: string
	position: { x: number; y: number }
	config: PromptNodeConfig | ConditionNodeConfig | LoopNodeConfig
}

export interface WorkflowEdge {
	id: string
	source: string
	target: string
	sourceHandle?: "true" | "false"
}

export interface Workflow {
	id: string
	name: string
	schedule: string | null
	enabled: boolean
	nodes: WorkflowNode[]
	edges: WorkflowEdge[]
	createdAt: string
	updatedAt: string
}
