import cron from "node-cron"
import type { Settings, MCPServerConfig } from "./settings"
import type { Workflow, FlowStep, PromptStepConfig, ConditionStepConfig, LoopStepConfig, MagiStepConfig } from "$lib/types/workflow"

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
		contextSize: typeof input.contextSize === "number" ? Math.max(0, Math.floor(input.contextSize)) : 0,
		mcpServers,
	}
}

function validateFlowStep(value: unknown, context: string): FlowStep {
	if (!isRecord(value)) throw new Error(`${context} must be an object`)
	const type = asString(value.type, `${context}.type`)
	const id    = asString(value.id,    `${context}.id`)
	const label = asString(value.label, `${context}.label`)

	if (!isRecord(value.config)) throw new Error(`${context}.config must be an object`)

	if (type === "prompt") {
		const config: PromptStepConfig = {
			prompt: asString(value.config.prompt ?? "", `${context}.config.prompt`),
		}
		return { type: "prompt", id, label, config }
	}

	if (type === "condition") {
		const config: ConditionStepConfig = {
			question: asString(value.config.question ?? "", `${context}.config.question`),
		}
		return {
			type: "condition", id, label, config,
			yes: validateFlowSteps(value.yes ?? [], `${context}.yes`),
			no:  validateFlowSteps(value.no  ?? [], `${context}.no`),
		}
	}

	if (type === "loop") {
		const config: LoopStepConfig = {
			stepId:  asString(value.config.stepId ?? "", `${context}.config.stepId`),
			parseAs: value.config.parseAs === "lines" ? "lines" : "json-array",
		}
		return {
			type: "loop", id, label, config,
			body: validateFlowSteps(value.body ?? [], `${context}.body`),
		}
	}

	if (type === "magi") {
		const config: MagiStepConfig = {
			prompt: asString(value.config.prompt ?? "", `${context}.config.prompt`),
		}
		return { type: "magi", id, label, config }
	}

	throw new Error(`${context}.type must be "prompt", "condition", "loop", or "magi"`)
}

function validateFlowSteps(value: unknown, context: string): FlowStep[] {
	if (!Array.isArray(value)) throw new Error(`${context} must be an array`)
	return value.map((item, i) => validateFlowStep(item, `${context}[${i}]`))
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
		id:        asString(input.id,   "id"),
		name:      asString(input.name, "name"),
		schedule:  validateSchedule(input.schedule),
		enabled:   asBoolean(input.enabled ?? false, "enabled"),
		steps:     validateFlowSteps(input.steps ?? [], "steps"),
		createdAt: asString(input.createdAt, "createdAt"),
		updatedAt: asString(input.updatedAt, "updatedAt"),
	}
}
