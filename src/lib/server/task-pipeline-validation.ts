import cron from "node-cron"
import type {
	DefinitionLintResult,
	PipelineDefinition,
	PipelineSchedulePolicy,
	PipelineStep,
	TaskConfig,
	TaskDefinition,
	TaskOutputType,
	TaskType,
} from "$lib/types/task-pipeline"

const ID_RE = /^[a-z0-9]([a-z0-9._-]*[a-z0-9])?$/

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value)
}

function asString(value: unknown, field: string): string {
	if (typeof value !== "string") throw new Error(`${field} must be a string`)
	return value
}

function optionalString(value: unknown, field: string): string | undefined {
	if (value === null || value === undefined || value === "") return undefined
	return asString(value, field)
}

function asBoolean(value: unknown, field: string): boolean {
	if (typeof value !== "boolean") throw new Error(`${field} must be a boolean`)
	return value
}

function clampInt(value: number, min: number, max: number): number {
	return Math.max(min, Math.min(max, Math.floor(value)))
}

function validateId(value: unknown, field: string): string {
	const id = asString(value, field).trim()
	if (!ID_RE.test(id)) {
		throw new Error(`${field} must use lowercase letters, numbers, dots, underscores, or dashes`)
	}
	return id
}

function validateTimeout(value: unknown, field: string, fallback = 0): number {
	if (value === undefined || value === null || value === "") return fallback
	if (typeof value !== "number" || !Number.isFinite(value)) throw new Error(`${field} must be a number`)
	return clampInt(value, 0, 3600)
}

function validateOutputType(value: unknown, field: string): TaskOutputType | undefined {
	if (value === undefined || value === null || value === "") return undefined
	if (value === "text" || value === "json") return value
	throw new Error(`${field} must be "text" or "json"`)
}

function validateTaskType(value: unknown): TaskType {
	if (value === "prompt" || value === "magi" || value === "shell") return value
	throw new Error('type must be "prompt", "magi", or "shell"')
}

function validateTaskConfig(type: TaskType, value: unknown): TaskConfig {
	if (!isRecord(value)) throw new Error("config must be an object")
	if (type === "prompt" || type === "magi") {
		const config: TaskConfig = {
			prompt: asString(value.prompt ?? "", "config.prompt"),
		}
		const outputType = validateOutputType(value.outputType, "config.outputType")
		if (outputType) config.outputType = outputType
		return config
	}
	const config: TaskConfig = {
		command: asString(value.command ?? "", "config.command"),
	}
	const cwd = optionalString(value.cwd, "config.cwd")
	if (cwd) config.cwd = cwd
	return config
}

export function validateTaskDefinition(input: unknown): TaskDefinition {
	if (!isRecord(input)) throw new Error("Task payload must be an object")
	const type = validateTaskType(input.type)
	const task: TaskDefinition = {
		id: validateId(input.id, "id"),
		name: asString(input.name, "name").trim() || "Untitled task",
		type,
		timeout: validateTimeout(input.timeout, "timeout"),
		config: validateTaskConfig(type, input.config ?? {}),
	}
	const description = optionalString(input.description, "description")
	if (description) task.description = description
	return task
}

function validateStringArray(value: unknown, field: string): string[] | undefined {
	if (value === undefined || value === null) return undefined
	if (!Array.isArray(value) || value.some((item) => typeof item !== "string")) {
		throw new Error(`${field} must be an array of strings`)
	}
	return value.map((item) => item.trim()).filter(Boolean)
}

function validateInputs(value: unknown, field: string): Record<string, string> | undefined {
	if (value === undefined || value === null) return undefined
	if (!isRecord(value)) throw new Error(`${field} must be an object`)
	return Object.fromEntries(Object.entries(value).map(([key, raw]) => [key, String(raw)]))
}

function validateSchedule(value: unknown): string | null {
	if (value === null || value === undefined || value === "") return null
	const schedule = asString(value, "schedule").trim()
	if (!schedule) return null
	if (!cron.validate(schedule)) throw new Error(`Invalid cron schedule: ${schedule}`)
	return schedule
}

function validateSchedulePolicy(value: unknown): PipelineSchedulePolicy | undefined {
	if (value === null || value === undefined) return undefined
	if (!isRecord(value)) throw new Error("schedulePolicy must be an object")
	const policy: PipelineSchedulePolicy = {}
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

function validatePipelineStep(value: unknown, index: number): PipelineStep {
	const context = `steps[${index}]`
	if (!isRecord(value)) throw new Error(`${context} must be an object`)
	const step: PipelineStep = {
		id: validateId(value.id, `${context}.id`),
		task: validateId(value.task, `${context}.task`),
	}
	const label = optionalString(value.label, `${context}.label`)
	if (label) step.label = label
	const inputs = validateInputs(value.inputs, `${context}.inputs`)
	if (inputs) step.inputs = inputs
	const dependsOn = validateStringArray(value.dependsOn ?? value.depends_on, `${context}.dependsOn`)
	if (dependsOn && dependsOn.length > 0) step.dependsOn = dependsOn
	const forEach = optionalString(value.forEach ?? value.for_each, `${context}.forEach`)
	if (forEach) step.forEach = forEach
	if (value.timeout !== undefined) step.timeout = validateTimeout(value.timeout, `${context}.timeout`)
	return step
}

export function validatePipelineDefinition(input: unknown): PipelineDefinition {
	if (!isRecord(input)) throw new Error("Pipeline payload must be an object")
	let steps: PipelineStep[] = []
	if (Object.hasOwn(input, "steps")) {
		if (!Array.isArray(input.steps)) throw new Error("steps must be an array")
		steps = input.steps.map((step, index) => validatePipelineStep(step, index))
	}
	const pipeline: PipelineDefinition = {
		id: validateId(input.id, "id"),
		name: asString(input.name, "name").trim() || "Untitled pipeline",
		enabled: asBoolean(input.enabled ?? false, "enabled"),
		schedule: validateSchedule(input.schedule),
		steps,
	}
	const description = optionalString(input.description, "description")
	if (description) pipeline.description = description
	const schedulePolicy = validateSchedulePolicy(input.schedulePolicy ?? input.schedule_policy)
	if (schedulePolicy) pipeline.schedulePolicy = schedulePolicy
	return pipeline
}

export function lintPipelineDefinition(pipeline: PipelineDefinition, tasks: TaskDefinition[]): DefinitionLintResult {
	const errors: string[] = []
	const warnings: string[] = []
	const taskIds = new Set(tasks.map((task) => task.id))
	const stepIds = new Set<string>()

	for (const step of pipeline.steps) {
		if (stepIds.has(step.id)) errors.push(`Duplicate step id "${step.id}"`)
		stepIds.add(step.id)
		if (!taskIds.has(step.task)) errors.push(`Step "${step.id}" references missing task "${step.task}"`)
	}

	for (const step of pipeline.steps) {
		for (const dependency of step.dependsOn ?? []) {
			if (dependency === step.id) {
				errors.push(`Step "${step.id}" cannot depend on itself`)
			} else if (!stepIds.has(dependency)) {
				errors.push(`Step "${step.id}" depends on missing step "${dependency}"`)
			}
		}
	}

	const visiting = new Set<string>()
	const visited = new Set<string>()
	const byId = new Map(pipeline.steps.map((step) => [step.id, step]))
	const visit = (stepId: string, path: string[]): void => {
		if (visited.has(stepId)) return
		if (visiting.has(stepId)) {
			errors.push(`Pipeline dependency cycle: ${[...path, stepId].join(" -> ")}`)
			return
		}
		const step = byId.get(stepId)
		if (!step) return
		visiting.add(stepId)
		for (const dependency of step.dependsOn ?? []) visit(dependency, [...path, stepId])
		visiting.delete(stepId)
		visited.add(stepId)
	}
	for (const step of pipeline.steps) visit(step.id, [])

	if (pipeline.enabled && !pipeline.schedule && !pipeline.schedulePolicy?.staleAfterSeconds) {
		warnings.push("Enabled pipeline has no cron schedule or stale-after policy")
	}

	return { ok: errors.length === 0, errors, warnings }
}
