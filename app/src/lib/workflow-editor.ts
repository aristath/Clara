import type { Node, Edge } from "@xyflow/svelte"
import type { Workflow, WorkflowNode, WorkflowEdge, LoopNodeConfig, NodeType } from "$lib/types/workflow"

export interface WorkflowEditorNodeData {
	label?: string
	prompt?: string
	question?: string
	stepId?: string
	parseAs?: "lines" | "json-array"
	bodyNodeCount?: number
	executionState?: "running" | "completed" | "skipped" | "error"
	executionOutput?: string
}

export interface DrillFrame {
	loopNodeId: string
	label: string
	parentNodes: Node[]
	parentEdges: Edge[]
	parentWfNodes: WorkflowNode[]
	bodyWfNodes: WorkflowNode[]
}

const VALID_TYPES: readonly NodeType[] = ["prompt", "condition", "loop"]

export function toFlowNodes(wfNodes: WorkflowNode[]): Node[] {
	return wfNodes.map((node) => {
		if (node.type === "prompt") {
			const config = node.config as { prompt?: string }
			return { id: node.id, type: "prompt", position: node.position, data: { label: node.label, prompt: config.prompt ?? "" } }
		}
		if (node.type === "condition") {
			const config = node.config as { question?: string }
			return { id: node.id, type: "condition", position: node.position, data: { label: node.label, question: config.question ?? "" } }
		}
		const config = node.config as LoopNodeConfig
		return {
			id: node.id,
			type: "loop",
			position: node.position,
			data: {
				label: node.label,
				stepId: config.stepId ?? "",
				parseAs: config.parseAs ?? "json-array",
				bodyNodeCount: config.body?.nodes?.length ?? 0,
			},
		}
	})
}

export function toFlowEdges(wfEdges: WorkflowEdge[]): Edge[] {
	return wfEdges.map((edge) => ({
		id: edge.id,
		source: edge.source,
		target: edge.target,
		sourceHandle: edge.sourceHandle ?? null,
	}))
}

export function fromFlowNodes(flowNodes: Node[], wfSource: WorkflowNode[]): WorkflowNode[] {
	const out: WorkflowNode[] = []
	for (const node of flowNodes) {
		if (!VALID_TYPES.includes(node.type as NodeType)) continue
		const type = node.type as NodeType
		const data = node.data as WorkflowEditorNodeData
		const base = { id: node.id, type, label: String(data.label ?? ""), position: node.position }

		if (type === "prompt") {
			out.push({ ...base, type: "prompt", config: { prompt: String(data.prompt ?? "") } })
			continue
		}

		if (type === "condition") {
			out.push({ ...base, type: "condition", config: { question: String(data.question ?? "") } })
			continue
		}

		const existing = wfSource.find((workflowNode) => workflowNode.id === node.id)
		const existingBody = existing?.type === "loop" ? (existing.config as LoopNodeConfig).body : { nodes: [], edges: [] }
		const parseAs = data.parseAs === "lines" ? "lines" : "json-array"
		out.push({
			...base,
			type: "loop",
			config: { stepId: String(data.stepId ?? ""), parseAs, body: existingBody },
		})
	}
	return out
}

export function fromFlowEdges(flowEdges: Edge[]): WorkflowEdge[] {
	return flowEdges.map((edge) => ({
		id: edge.id,
		source: edge.source,
		target: edge.target,
		...(edge.sourceHandle ? { sourceHandle: edge.sourceHandle as "true" | "false" } : {}),
	}))
}

export function buildWorkflowFromView(
	workflow: Workflow,
	viewNodes: Node[],
	viewEdges: Edge[],
	drillStack: DrillFrame[],
	name: string,
	schedule: string,
	enabled: boolean,
): Workflow {
	const wfSource = drillStack.length > 0 ? drillStack[drillStack.length - 1].bodyWfNodes : workflow.nodes
	let innerNodes = fromFlowNodes(viewNodes, wfSource)
	let innerEdges = fromFlowEdges(viewEdges)

	for (let i = drillStack.length - 1; i >= 0; i--) {
		const frame = drillStack[i]
		const parentWfNodes = fromFlowNodes(frame.parentNodes, frame.parentWfNodes).map((node) => {
			if (node.id !== frame.loopNodeId || node.type !== "loop") return node
			const config = node.config as LoopNodeConfig
			return { ...node, config: { ...config, body: { nodes: innerNodes, edges: innerEdges } } }
		})
		innerNodes = parentWfNodes
		innerEdges = fromFlowEdges(frame.parentEdges)
	}

	return {
		...workflow,
		name,
		schedule: schedule.trim() || null,
		enabled,
		nodes: innerNodes,
		edges: innerEdges,
		updatedAt: new Date().toISOString(),
	}
}
