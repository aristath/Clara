import cron from "node-cron"
import type {
	DefinitionLintResult,
	TaskDefinition,
	TaskOrchestratorStep,
	TaskSchedulePolicy,
	TaskStep,
	TaskStepBase,
	StepConfig,
	StepOutputType,
	StepResumePolicy,
	StepType,
} from "$lib/types/task"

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

function optionalScalar(value: unknown, field: string): string | number | boolean | null | undefined {
	if (value === undefined) return undefined
	if (value === null || typeof value === "string" || typeof value === "number" || typeof value === "boolean")
		return value
	throw new Error(`${field} must be a string, number, boolean, or null`)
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

function assertKnownKeys(value: Record<string, unknown>, allowed: Set<string>, context: string): void {
	for (const key of Object.keys(value)) {
		if (allowed.has(key)) continue
		throw new Error(`${context}.${key} is not supported`)
	}
}

function validateTimeout(value: unknown, field: string, fallback = 0): number {
	if (value === undefined || value === null || value === "") return fallback
	if (typeof value !== "number" || !Number.isFinite(value)) throw new Error(`${field} must be a number`)
	return clampInt(value, 0, 3600)
}

function validateResumePolicy(value: unknown, field: string): StepResumePolicy | undefined {
	if (value === undefined || value === null || value === "") return undefined
	if (value === "auto" || value === "idempotent" || value === "non_resumable") return value
	throw new Error(`${field} must be "auto", "idempotent", or "non_resumable"`)
}

function validateOutputType(value: unknown, field: string): StepOutputType | undefined {
	if (value === undefined || value === null || value === "") return undefined
	if (value === "text" || value === "json") return value
	throw new Error(`${field} must be "text" or "json"`)
}

function validateLoopParseMode(value: unknown, field: string): "lines" | "json-array" {
	if (value === undefined || value === null || value === "") return "json-array"
	if (value === "lines" || value === "json-array") return value
	throw new Error(`${field} must be "lines" or "json-array"`)
}

function validateToolArgs(value: unknown, field: string): Record<string, unknown> | undefined {
	if (value === undefined || value === null) return undefined
	if (!isRecord(value)) throw new Error(`${field} must be an object`)
	return value
}

function validateStepConfig(type: StepType, value: unknown): StepConfig {
	if (!isRecord(value)) throw new Error("config must be an object")
	if (type === "prompt" || type === "magi") {
		const config: StepConfig = {
			prompt: asString(value.prompt ?? "", "config.prompt"),
		}
		const outputType = validateOutputType(value.outputType, "config.outputType")
		if (outputType) config.outputType = outputType
		return config
	}
	if (type === "tool") {
		const config: StepConfig = {
			tool: asString(value.tool ?? "", "config.tool"),
		}
		const args = validateToolArgs(value.args, "config.args")
		if (args) config.args = args
		const outputType = validateOutputType(value.outputType, "config.outputType")
		if (outputType) config.outputType = outputType
		return config
	}
	const config: StepConfig = {
		command: asString(value.command ?? "", "config.command"),
	}
	const cwd = optionalString(value.cwd, "config.cwd")
	if (cwd) config.cwd = cwd
	const outputType = validateOutputType(value.outputType, "config.outputType")
	if (outputType) config.outputType = outputType
	return config
}

function validateStringArray(value: unknown, field: string): string[] | undefined {
	if (value === undefined || value === null) return undefined
	if (!Array.isArray(value) || value.some((item) => typeof item !== "string")) {
		throw new Error(`${field} must be an array of strings`)
	}
	return (value as string[]).map((item) => item.trim()).filter(Boolean)
}

function optionalInt(value: unknown, field: string, min: number, max: number): number | undefined {
	if (value === undefined || value === null || value === "") return undefined
	if (typeof value !== "number" || !Number.isFinite(value)) throw new Error(`${field} must be a number`)
	return clampInt(value, min, max)
}

function validateSchedule(value: unknown): string | null {
	if (value === null || value === undefined || value === "") return null
	const schedule = asString(value, "schedule").trim()
	if (!schedule) return null
	if (!cron.validate(schedule)) throw new Error(`Invalid cron schedule: ${schedule}`)
	return schedule
}

function validateSchedulePolicy(value: unknown): TaskSchedulePolicy | undefined {
	if (value === null || value === undefined) return undefined
	if (!isRecord(value)) throw new Error("schedulePolicy must be an object")
	assertKnownKeys(value, new Set(["staleAfterSeconds", "runWhen", "priority"]), "schedulePolicy")
	const policy: TaskSchedulePolicy = {}
	const staleAfter = value.staleAfterSeconds
	if (typeof staleAfter === "number" && Number.isFinite(staleAfter)) {
		policy.staleAfterSeconds = clampInt(staleAfter, 0, 365 * 24 * 60 * 60)
	}
	const runWhen = value.runWhen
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

function validateTaskStepBase(value: Record<string, unknown>, context: string): TaskStepBase {
	if (!isRecord(value)) throw new Error(`${context} must be an object`)
	const step: TaskStepBase = {
		id: validateId(value.id, `${context}.id`),
	}
	const label = optionalString(value.label, `${context}.label`)
	if (label) step.label = label
	const dependsOn = validateStringArray(value.dependsOn, `${context}.dependsOn`)
	if (dependsOn && dependsOn.length > 0) step.dependsOn = dependsOn
	if (value.timeout !== undefined) step.timeout = validateTimeout(value.timeout, `${context}.timeout`)
	const resumePolicy = validateResumePolicy(value.resumePolicy, `${context}.resumePolicy`)
	if (resumePolicy) step.resumePolicy = resumePolicy
	const idempotencyKey = optionalString(value.idempotencyKey, `${context}.idempotencyKey`)
	if (idempotencyKey) step.idempotencyKey = idempotencyKey
	return step
}

function validateTaskStep(value: unknown, context: string): TaskStep {
	if (!isRecord(value)) throw new Error(`${context} must be an object`)
	const rawType = value.type
	if (rawType === "prompt" || rawType === "magi" || rawType === "shell" || rawType === "tool") {
		assertKnownKeys(
			value,
			new Set(["id", "label", "dependsOn", "timeout", "resumePolicy", "idempotencyKey", "type", "config"]),
			context,
		)
		return {
			...validateTaskStepBase(value, context),
			type: rawType,
			config: validateStepConfig(rawType, value.config ?? {}),
		}
	}
	if (rawType === "orchestrator") {
		assertKnownKeys(
			value,
			new Set(["id", "label", "dependsOn", "timeout", "resumePolicy", "idempotencyKey", "type", "file"]),
			context,
		)
		const step: TaskOrchestratorStep = {
			...validateTaskStepBase(value, context),
			type: "orchestrator",
			file: asString(value.file ?? "", `${context}.file`),
		}
		return step
	}
	if (rawType === "condition") {
		assertKnownKeys(
			value,
			new Set([
				"id",
				"label",
				"dependsOn",
				"timeout",
				"resumePolicy",
				"idempotencyKey",
				"type",
				"question",
				"yes",
				"no",
			]),
			context,
		)
		return {
			...validateTaskStepBase(value, context),
			type: "condition",
			question: asString(value.question ?? "", `${context}.question`),
			yes: validateTaskSteps(value.yes ?? [], `${context}.yes`),
			no: validateTaskSteps(value.no ?? [], `${context}.no`),
		}
	}
	if (rawType === "loop") {
		assertKnownKeys(
			value,
			new Set([
				"id",
				"label",
				"dependsOn",
				"timeout",
				"resumePolicy",
				"idempotencyKey",
				"type",
				"stepId",
				"itemsFrom",
				"parseAs",
				"concurrency",
				"body",
			]),
			context,
		)
		const stepId = optionalString(value.stepId, `${context}.stepId`)
		const itemsFrom = optionalString(value.itemsFrom, `${context}.itemsFrom`)?.trim()
		if ((stepId ? 1 : 0) + (itemsFrom ? 1 : 0) !== 1) {
			throw new Error(`${context} must set exactly one of stepId or itemsFrom`)
		}
		return {
			...validateTaskStepBase(value, context),
			type: "loop",
			...(stepId ? { stepId: validateId(stepId, `${context}.stepId`) } : {}),
			...(itemsFrom ? { itemsFrom } : {}),
			parseAs: validateLoopParseMode(value.parseAs, `${context}.parseAs`),
			concurrency: optionalInt(value.concurrency, `${context}.concurrency`, 1, 100),
			body: validateTaskSteps(value.body ?? [], `${context}.body`),
		}
	}
	if (rawType === "until") {
		assertKnownKeys(
			value,
			new Set([
				"id",
				"label",
				"dependsOn",
				"timeout",
				"resumePolicy",
				"idempotencyKey",
				"type",
				"condition",
				"stopStepId",
				"stopPath",
				"stopEquals",
				"maxIterations",
				"body",
			]),
			context,
		)
		const condition = optionalString(value.condition, `${context}.condition`)
		const stopStepId = optionalString(value.stopStepId, `${context}.stopStepId`)
		if (condition && stopStepId) throw new Error(`${context} must set condition or stopStepId, not both`)
		if (!condition && !stopStepId) throw new Error(`${context} must set condition or stopStepId`)
		const stopEquals = optionalScalar(value.stopEquals, `${context}.stopEquals`)
		if (stopStepId && stopEquals === undefined)
			throw new Error(`${context}.stopEquals is required when stopStepId is set`)
		if (!stopStepId && (value.stopPath !== undefined || value.stopEquals !== undefined)) {
			throw new Error(`${context}.stopPath and ${context}.stopEquals require stopStepId`)
		}
		return {
			...validateTaskStepBase(value, context),
			type: "until",
			...(condition ? { condition } : {}),
			...(stopStepId ? { stopStepId: validateId(stopStepId, `${context}.stopStepId`) } : {}),
			...(stopStepId && value.stopPath !== undefined
				? { stopPath: optionalString(value.stopPath, `${context}.stopPath`) ?? "" }
				: {}),
			...(stopStepId ? { stopEquals: stopEquals as string | number | boolean | null } : {}),
			maxIterations: optionalInt(value.maxIterations, `${context}.maxIterations`, 1, 100) ?? 10,
			body: validateTaskSteps(value.body ?? [], `${context}.body`),
		}
	}
	throw new Error(
		`${context}.type must be "prompt", "magi", "shell", "tool", "orchestrator", "condition", "loop", or "until"`,
	)
}

function validateTaskSteps(value: unknown, context: string): TaskStep[] {
	if (!Array.isArray(value)) throw new Error(`${context} must be an array`)
	return value.map((step, index) => validateTaskStep(step, `${context}[${index}]`))
}

export function validateTaskDefinition(input: unknown): TaskDefinition {
	if (!isRecord(input)) throw new Error("Task payload must be an object")
	assertKnownKeys(
		input,
		new Set([
			"id",
			"name",
			"description",
			"tags",
			"enabled",
			"schedule",
			"cwd",
			"statePath",
			"schedulePolicy",
			"steps",
			"taskDir",
			"format",
		]),
		"task",
	)
	let steps: TaskStep[] = []
	if (Object.hasOwn(input, "steps")) {
		steps = validateTaskSteps(input.steps, "steps")
	}
	const task: TaskDefinition = {
		id: validateId(input.id, "id"),
		name: asString(input.name, "name").trim() || "Untitled task",
		enabled: asBoolean(input.enabled ?? false, "enabled"),
		schedule: validateSchedule(input.schedule),
		steps,
	}
	const description = optionalString(input.description, "description")
	if (description) task.description = description
	const tags = validateStringArray(input.tags, "tags")
	if (tags && tags.length > 0) task.tags = tags
	const cwd = optionalString(input.cwd, "cwd")?.trim()
	if (cwd) task.cwd = cwd
	const statePath = optionalString(input.statePath, "statePath")?.trim()
	if (statePath) task.statePath = statePath
	const schedulePolicy = validateSchedulePolicy(input.schedulePolicy)
	if (schedulePolicy) task.schedulePolicy = schedulePolicy
	const taskDir = optionalString(input.taskDir, "taskDir")?.trim()
	if (taskDir) task.taskDir = taskDir
	return task
}

function walkTaskSteps(steps: TaskStep[], visit: (step: TaskStep) => void): void {
	for (const step of steps) {
		visit(step)
		if (step.type === "condition") {
			walkTaskSteps(step.yes, visit)
			walkTaskSteps(step.no, visit)
		} else if (step.type === "loop" || step.type === "until") {
			walkTaskSteps(step.body, visit)
		}
	}
}

function nestedStepIds(steps: TaskStep[]): Set<string> {
	const ids = new Set<string>()
	walkTaskSteps(steps, (step) => ids.add(step.id))
	return ids
}

export function lintTaskDefinition(task: TaskDefinition): DefinitionLintResult {
	const errors: string[] = []
	const warnings: string[] = []
	const stepIds = new Set<string>()
	const steps: TaskStep[] = []

	walkTaskSteps(task.steps, (step) => steps.push(step))

	for (const step of steps) {
		if (stepIds.has(step.id)) errors.push(`Duplicate step id "${step.id}"`)
		stepIds.add(step.id)
	}

	for (const step of steps) {
		for (const dependency of step.dependsOn ?? []) {
			if (dependency === step.id) {
				errors.push(`Step "${step.id}" cannot depend on itself`)
			} else if (!stepIds.has(dependency)) {
				errors.push(`Step "${step.id}" depends on missing step "${dependency}"`)
			}
		}
		if (step.type === "loop" && step.stepId && !stepIds.has(step.stepId)) {
			errors.push(`Loop "${step.id}" references missing source step "${step.stepId}"`)
		}
		if (step.type === "until" && step.stopStepId && !nestedStepIds(step.body).has(step.stopStepId)) {
			errors.push(`Until "${step.id}" references missing body stop step "${step.stopStepId}"`)
		}
	}

	const visiting = new Set<string>()
	const visited = new Set<string>()
	const byId = new Map(steps.map((step) => [step.id, step]))
	const visit = (stepId: string, path: string[]): void => {
		if (visited.has(stepId)) return
		if (visiting.has(stepId)) {
			errors.push(`Task dependency cycle: ${[...path, stepId].join(" -> ")}`)
			return
		}
		const step = byId.get(stepId)
		if (!step) return
		visiting.add(stepId)
		for (const dependency of step.dependsOn ?? []) visit(dependency, [...path, stepId])
		visiting.delete(stepId)
		visited.add(stepId)
	}
	for (const step of steps) visit(step.id, [])

	if (task.enabled && !task.schedule && !task.schedulePolicy?.staleAfterSeconds) {
		warnings.push("Enabled task has no cron schedule or stale-after policy")
	}

	return { ok: errors.length === 0, errors, warnings }
}
