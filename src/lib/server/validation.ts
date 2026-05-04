import cron from "node-cron"
import type { Settings, MCPServerConfig } from "./settings"
import { WORKSPACE_DIR } from "./workspace"
import type { Workflow, FlowStep, PromptStepConfig, ConditionStepConfig, LoopStepConfig, UntilStepConfig, MagiStepConfig, ShellStepConfig, WorkflowSchedulePolicy } from "$lib/types/workflow"

const SLUG_RE = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?$/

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

function clampInt(value: number, min: number, max: number): number {
	return Math.max(min, Math.min(max, Math.floor(value)))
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
	const rawWorkspace = typeof input.workspace === "string" ? input.workspace.trim() : ""
	const result: Settings = {
		llmBaseUrl: asString(input.llmBaseUrl ?? "", "llmBaseUrl"),
		llmApiKey: asString(input.llmApiKey ?? "", "llmApiKey"),
		defaultModel: asString(input.defaultModel ?? "", "defaultModel"),
		contextSize: typeof input.contextSize === "number" ? Math.max(0, Math.floor(input.contextSize)) : 0,
		workspace: rawWorkspace || WORKSPACE_DIR,
		mcpServers,
	}
	if (isRecord(input.postRunHook)) {
		result.postRunHook = { workflowId: asString(input.postRunHook.workflowId, "postRunHook.workflowId") }
	}
	if (isRecord(input.memoryContext)) {
		const memoryContext: Settings["memoryContext"] = {}
		if (typeof input.memoryContext.enabled === "boolean") memoryContext.enabled = input.memoryContext.enabled
		if (typeof input.memoryContext.limit === "number") memoryContext.limit = Math.max(1, Math.floor(input.memoryContext.limit))
		if (typeof input.memoryContext.minScore === "number") memoryContext.minScore = input.memoryContext.minScore
		if (typeof input.memoryContext.maxChars === "number") memoryContext.maxChars = Math.max(200, Math.floor(input.memoryContext.maxChars))
		if (typeof input.memoryContext.timeoutMs === "number") memoryContext.timeoutMs = Math.max(100, Math.floor(input.memoryContext.timeoutMs))
		result.memoryContext = memoryContext
	}
	return result
}

function validateFlowStep(value: unknown, context: string): FlowStep {
	if (!isRecord(value)) throw new Error(`${context} must be an object`)
	const type = asString(value.type, `${context}.type`)
	const id    = asString(value.id,    `${context}.id`)
	const label = asString(value.label, `${context}.label`)
	const stepOptions: Pick<FlowStep, "retrospective" | "timeout"> = {}
	if (value.retrospective === true) stepOptions.retrospective = true
	if (typeof value.timeout === "number" && Number.isFinite(value.timeout)) {
		stepOptions.timeout = clampInt(value.timeout, 0, 3600)
	}

	if (!isRecord(value.config)) throw new Error(`${context}.config must be an object`)

	if (type === "prompt") {
		const config: PromptStepConfig = {
			prompt: asString(value.config.prompt ?? "", `${context}.config.prompt`),
		}
		if (value.config.outputType === "json" || value.config.outputType === "text") config.outputType = value.config.outputType
		return { type: "prompt", id, label, ...stepOptions, config }
	}

	if (type === "condition") {
		const config: ConditionStepConfig = {
			question: asString(value.config.question ?? "", `${context}.config.question`),
		}
		return {
			type: "condition", id, label, ...stepOptions, config,
			yes: validateFlowSteps(value.yes ?? [], `${context}.yes`),
			no:  validateFlowSteps(value.no  ?? [], `${context}.no`),
		}
	}

	if (type === "loop") {
		const config: LoopStepConfig = {
			stepId:  asString(value.config.stepId ?? "", `${context}.config.stepId`),
			parseAs: value.config.parseAs === "lines" ? "lines" : "json-array",
		}
		if (typeof value.config.concurrency === "number") config.concurrency = Math.max(1, Math.floor(value.config.concurrency))
		return {
			type: "loop", id, label, ...stepOptions, config,
			body: validateFlowSteps(value.body ?? [], `${context}.body`),
		}
	}

	if (type === "until") {
		const config: UntilStepConfig = {
			condition:     asString(value.config.condition ?? "", `${context}.config.condition`),
			maxIterations: typeof value.config.maxIterations === "number" ? Math.max(1, Math.floor(value.config.maxIterations)) : 10,
		}
		return {
			type: "until", id, label, ...stepOptions, config,
			body: validateFlowSteps(value.body ?? [], `${context}.body`),
		}
	}

	if (type === "magi") {
		const config: MagiStepConfig = {
			prompt: asString(value.config.prompt ?? "", `${context}.config.prompt`),
		}
		if (value.config.outputType === "json" || value.config.outputType === "text") config.outputType = value.config.outputType
		return { type: "magi", id, label, ...stepOptions, config }
	}

	if (type === "shell") {
		const config: ShellStepConfig = {
			command: asString(value.config.command ?? "", `${context}.config.command`),
		}
		if (typeof value.config.cwd === "string") config.cwd = value.config.cwd
		if (typeof value.config.timeout === "number") config.timeout = Math.max(1, Math.floor(value.config.timeout))
		return { type: "shell", id, label, ...stepOptions, config }
	}

	throw new Error(`${context}.type must be "prompt", "condition", "loop", "until", "magi", or "shell"`)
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

function validateSchedulePolicy(value: unknown): WorkflowSchedulePolicy | undefined {
	if (value === null || value === undefined) return undefined
	if (!isRecord(value)) throw new Error("schedulePolicy must be an object")
	const policy: WorkflowSchedulePolicy = {}
	const staleAfter = value.staleAfterSeconds ?? value.stale_after_seconds
	if (typeof staleAfter === "number" && Number.isFinite(staleAfter)) {
		policy.staleAfterSeconds = clampInt(staleAfter, 0, 365 * 24 * 60 * 60)
	}
	const runWhen = value.runWhen ?? value.run_when
	if (runWhen === "idle" || runWhen === "immediate") {
		policy.runWhen = runWhen
	} else if (runWhen !== undefined) {
		throw new Error('schedulePolicy.runWhen must be "idle" or "immediate"')
	}
	if (typeof value.priority === "number" && Number.isFinite(value.priority)) {
		policy.priority = clampInt(value.priority, -1000, 1000)
	}
	return Object.keys(policy).length > 0 ? policy : undefined
}

function collectStepIds(steps: FlowStep[], seen: Map<string, string>, path = "steps"): void {
	steps.forEach((step, idx) => {
		const here = `${path}[${idx}]`
		const prev = seen.get(step.id)
		if (prev) throw new Error(`Duplicate step id "${step.id}" — first seen at ${prev}, again at ${here}. Step ids must be unique within a workflow.`)
		seen.set(step.id, here)
		if (step.type === "condition") {
			collectStepIds(step.yes, seen, `${here}.yes`)
			collectStepIds(step.no, seen, `${here}.no`)
		} else if (step.type === "loop" || step.type === "until") {
			collectStepIds(step.body, seen, `${here}.body`)
		}
	})
}

function validateLoopStepRefs(steps: FlowStep[], available = new Set<string>(), path = "steps"): void {
	steps.forEach((step, idx) => {
		const here = `${path}[${idx}]`
		if (step.type === "loop") {
			if (!available.has(step.config.stepId)) {
				throw new Error(`${here}.config.stepId references unknown or later step "${step.config.stepId}"`)
			}
			validateLoopStepRefs(step.body, new Set(available), `${here}.body`)
			available.add(step.id)
			return
		}
		if (step.type === "condition") {
			const branchAvailable = new Set(available)
			branchAvailable.add(step.id)
			validateLoopStepRefs(step.yes, new Set(branchAvailable), `${here}.yes`)
			validateLoopStepRefs(step.no, new Set(branchAvailable), `${here}.no`)
			available.add(step.id)
			return
		}
		if (step.type === "until") {
			validateLoopStepRefs(step.body, new Set(available), `${here}.body`)
			available.add(step.id)
			return
		}
		available.add(step.id)
	})
}

export function validateWorkflow(input: unknown): Workflow {
	if (!isRecord(input)) throw new Error("Workflow payload must be an object")
	const id = asString(input.id, "id")
	if (!SLUG_RE.test(id)) throw new Error(`Workflow id must be a kebab-case slug (got: "${id}")`)
	const steps = validateFlowSteps(input.steps ?? [], "steps")
	collectStepIds(steps, new Map())
	validateLoopStepRefs(steps)
	const workflow: Workflow = {
		id,
		name:     asString(input.name, "name"),
		schedule: validateSchedule(input.schedule),
		enabled:  asBoolean(input.enabled ?? false, "enabled"),
		steps,
	}
	const schedulePolicy = validateSchedulePolicy(input.schedulePolicy ?? input.schedule_policy)
	if (schedulePolicy) workflow.schedulePolicy = schedulePolicy
	return workflow
}
