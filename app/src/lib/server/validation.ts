import cron from "node-cron"
import type { Settings, MCPServerConfig } from "./settings"
import type {
	Workflow,
	WorkflowEdge,
	WorkflowNode,
	PromptNodeConfig,
	ConditionNodeConfig,
	LoopNodeConfig,
} from "$lib/types/workflow"

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value)
}

function asString(value: unknown, field: string): string {
	if (typeof value !== "string") throw new Error(`${field} must be a string`)
	return value
}

function asOptionalString(value: unknown, field: string): string | null {
	if (value === null || value === undefined || value === "") return null
	return asString(value, field)
}

function asBoolean(value: unknown, field: string): boolean {
	if (typeof value !== "boolean") throw new Error(`${field} must be a boolean`)
	return value
}

function asStringArray(value: unknown, field: string): string[] {
	if (!Array.isArray(value) || value.some((item) => typeof item !== "string")) {
		throw new Error(`${field} must be an array of strings`)
	}
	return value
}

function asPosition(value: unknown, field: string): { x: number; y: number } {
	if (!isRecord(value) || typeof value.x !== "number" || typeof value.y !== "number") {
		throw new Error(`${field} must be an object with numeric x and y`)
	}
	return { x: value.x, y: value.y }
}

function validateMCPServerConfig(value: unknown, index: number): MCPServerConfig {
	if (!isRecord(value)) throw new Error(`mcpServers[${index}] must be an object`)
	let env: Record<string, string> | undefined
	if (value.env !== undefined) {
		if (!isRecord(value.env)) throw new Error(`mcpServers[${index}].env must be an object`)
		env = {}
		for (const [key, raw] of Object.entries(value.env)) {
			if (typeof raw !== "string") throw new Error(`mcpServers[${index}].env.${key} must be a string`)
			env[key] = raw
		}
	}
	return {
		name: asString(value.name, `mcpServers[${index}].name`).trim(),
		command: asString(value.command, `mcpServers[${index}].command`).trim(),
		args: value.args === undefined ? undefined : asStringArray(value.args, `mcpServers[${index}].args`),
		env,
	}
}

export function validateSettings(input: unknown): Settings {
	if (!isRecord(input)) throw new Error("Settings payload must be an object")
	const mcpServers = Array.isArray(input.mcpServers) ? input.mcpServers.map(validateMCPServerConfig) : []
	return {
		llmBaseUrl: asString(input.llmBaseUrl ?? "", "llmBaseUrl"),
		llmApiKey: asString(input.llmApiKey ?? "", "llmApiKey"),
		defaultModel: asString(input.defaultModel ?? "", "defaultModel"),
		mcpServers,
	}
}

function validateWorkflowEdge(value: unknown, index: number): WorkflowEdge {
	if (!isRecord(value)) throw new Error(`edges[${index}] must be an object`)
	const sourceHandle = value.sourceHandle
	if (sourceHandle !== undefined && sourceHandle !== "true" && sourceHandle !== "false") {
		throw new Error(`edges[${index}].sourceHandle must be "true" or "false"`)
	}
	return {
		id: asString(value.id, `edges[${index}].id`),
		source: asString(value.source, `edges[${index}].source`),
		target: asString(value.target, `edges[${index}].target`),
		...(sourceHandle ? { sourceHandle } : {}),
	}
}

function validateWorkflowNode(value: unknown, index: number): WorkflowNode {
	if (!isRecord(value)) throw new Error(`nodes[${index}] must be an object`)
	const type = asString(value.type, `nodes[${index}].type`)
	const base = {
		id: asString(value.id, `nodes[${index}].id`),
		type,
		label: asString(value.label, `nodes[${index}].label`),
		position: asPosition(value.position, `nodes[${index}].position`),
	}

	if (!isRecord(value.config)) throw new Error(`nodes[${index}].config must be an object`)

	if (type === "prompt") {
		const config: PromptNodeConfig = {
			prompt: asString(value.config.prompt ?? "", `nodes[${index}].config.prompt`),
		}
		return { ...base, type: "prompt", config }
	}

	if (type === "condition") {
		const config: ConditionNodeConfig = {
			question: asString(value.config.question ?? "", `nodes[${index}].config.question`),
		}
		return { ...base, type: "condition", config }
	}

	if (type === "loop") {
		const body = value.config.body
		if (!isRecord(body)) throw new Error(`nodes[${index}].config.body must be an object`)
		const config: LoopNodeConfig = {
			stepId: asString(value.config.stepId ?? "", `nodes[${index}].config.stepId`),
			parseAs: value.config.parseAs === "lines" ? "lines" : "json-array",
			body: {
				nodes: validateWorkflowNodes(body.nodes ?? []),
				edges: validateWorkflowEdges(body.edges ?? []),
			},
		}
		return { ...base, type: "loop", config }
	}

	throw new Error(`nodes[${index}].type must be "prompt", "condition", or "loop"`)
}

function validateWorkflowNodes(value: unknown): WorkflowNode[] {
	if (!Array.isArray(value)) throw new Error("nodes must be an array")
	return value.map(validateWorkflowNode)
}

function validateWorkflowEdges(value: unknown): WorkflowEdge[] {
	if (!Array.isArray(value)) throw new Error("edges must be an array")
	return value.map(validateWorkflowEdge)
}

function validateSchedule(value: unknown): string | null {
	const schedule = asOptionalString(value, "schedule")
	if (!schedule) return null
	if (!cron.validate(schedule)) throw new Error(`Invalid cron schedule: ${schedule}`)
	return schedule
}

export function validateWorkflow(input: unknown): Workflow {
	if (!isRecord(input)) throw new Error("Workflow payload must be an object")
	return {
		id: asString(input.id, "id"),
		name: asString(input.name, "name"),
		schedule: validateSchedule(input.schedule),
		enabled: asBoolean(input.enabled ?? false, "enabled"),
		nodes: validateWorkflowNodes(input.nodes ?? []),
		edges: validateWorkflowEdges(input.edges ?? []),
		createdAt: asString(input.createdAt, "createdAt"),
		updatedAt: asString(input.updatedAt, "updatedAt"),
	}
}
