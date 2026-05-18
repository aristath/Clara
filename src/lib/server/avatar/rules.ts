import { getAppHandle } from "../core/app-db"
import { listTasks } from "../tasks/definitions"
import { getBuiltinToolDefinitions } from "../tools/registry"
import type {
	AvatarExpressionRule,
	AvatarRestoreTarget,
	AvatarRuleFilter,
	AvatarRuleOptions,
	AvatarTaskOption,
	AvatarToolOption,
	AvatarTriggerOption,
} from "$lib/types/avatar"

const AVATAR_RULES_KEY = "avatar_expression_rules"

export const AVATAR_TRIGGER_OPTIONS: AvatarTriggerOption[] = [
	{
		eventType: "chat.started",
		label: "Chat starts",
		category: "Chat",
		description: "A user starts a foreground chat turn.",
	},
	{
		eventType: "llm.request.started",
		label: "Clara starts thinking",
		category: "LLM",
		description: "The model request starts and Clara is preparing a response or tool call.",
	},
	{
		eventType: "llm.first_token",
		label: "Clara starts answering",
		category: "LLM",
		description: "The first visible answer token arrives.",
		filterKind: "channel",
		defaultFilter: { channel: "content" },
	},
	{
		eventType: "tool.call.started",
		label: "Tool starts",
		category: "Tools",
		description: "A specific tool starts running.",
		filterKind: "tool",
	},
	{
		eventType: "tool.call.finished",
		label: "Tool fails",
		category: "Tools",
		description: "A tool call finishes with an error.",
		filterKind: "error",
		defaultFilter: { errorOnly: true },
	},
	{
		eventType: "task.started",
		label: "Task starts",
		category: "Tasks",
		description: "A task run begins.",
		filterKind: "task",
	},
	{
		eventType: "task.step.started",
		label: "Task step starts",
		category: "Tasks",
		description: "A task step begins.",
		filterKind: "step",
	},
	{
		eventType: "task.finished",
		label: "Task fails",
		category: "Tasks",
		description: "A task run finishes with an error.",
		filterKind: "error",
		defaultFilter: { errorOnly: true },
	},
	{
		eventType: "autonomy.started",
		label: "Autonomy starts",
		category: "Autonomy",
		description: "Clara begins an idle autonomy moment.",
	},
	{
		eventType: "autonomy.error",
		label: "Autonomy errors",
		category: "Autonomy",
		description: "An autonomy turn fails.",
		filterKind: "error",
		defaultFilter: { errorOnly: true },
	},
]

export function loadAvatarRules(): AvatarExpressionRule[] {
	return avatarRulesFrom(getAppHandle().getAppSetting<unknown>(AVATAR_RULES_KEY))
}

export function saveAvatarRules(rules: unknown): AvatarExpressionRule[] {
	const normalized = avatarRulesFrom(rules)
	getAppHandle().setAppSetting(AVATAR_RULES_KEY, normalized)
	return normalized
}

export async function avatarRuleOptions(): Promise<AvatarRuleOptions> {
	return {
		triggers: AVATAR_TRIGGER_OPTIONS,
		tools: await avatarToolOptions(),
		tasks: avatarTaskOptions(),
	}
}

export function avatarRulesFrom(value: unknown): AvatarExpressionRule[] {
	if (!Array.isArray(value)) return []
	return value.map((item, index) => avatarRuleFrom(item, index))
}

function avatarRuleFrom(value: unknown, index: number): AvatarExpressionRule {
	const raw = isRecord(value) ? value : {}
	const trigger = typeof raw.eventType === "string" && raw.eventType.trim()
		? raw.eventType.trim()
		: "llm.request.started"
	const filter = avatarRuleFilterFrom(raw.filter)
	const rangeMin = intensityValue(raw.rangeMin, 0.4)
	const rangeMax = intensityValue(raw.rangeMax, rangeMin)
	const finalRangeMin = intensityValue(raw.finalRangeMin, rangeMin)
	const finalRangeMax = intensityValue(raw.finalRangeMax, rangeMax)
	return {
		id: stringValue(raw.id, `rule-${index + 1}`),
		enabled: raw.enabled !== false,
		name: stringValue(raw.name, defaultRuleName(trigger)),
		eventType: trigger,
		filter,
		expression: stringValue(raw.expression, "thinking"),
		rangeMin: Math.min(rangeMin, rangeMax),
		rangeMax: Math.max(rangeMin, rangeMax),
		finalRangeMin: Math.min(finalRangeMin, finalRangeMax),
		finalRangeMax: Math.max(finalRangeMin, finalRangeMax),
		rampTimeSeconds: nonNegativeNumber(raw.rampTimeSeconds, 0),
		restore: restoreTarget(raw.restore),
		holdSeconds: holdSecondsValue(raw.holdSeconds, 0),
		priority: integerValue(raw.priority, index),
		updatedAt: integerValue(raw.updatedAt, Date.now()),
	}
}

function avatarRuleFilterFrom(value: unknown): AvatarRuleFilter {
	if (!isRecord(value)) return {}
	const filter: AvatarRuleFilter = {}
	if (typeof value.toolName === "string" && value.toolName.trim()) filter.toolName = value.toolName.trim()
	if (typeof value.taskId === "string" && value.taskId.trim()) filter.taskId = value.taskId.trim()
	if (typeof value.stepId === "string" && value.stepId.trim()) filter.stepId = value.stepId.trim()
	if (value.channel === "content" || value.channel === "reasoning") filter.channel = value.channel
	if (typeof value.errorOnly === "boolean") filter.errorOnly = value.errorOnly
	return filter
}

function defaultRuleName(eventType: string): string {
	return AVATAR_TRIGGER_OPTIONS.find((option) => option.eventType === eventType)?.label ?? "Avatar rule"
}

async function avatarToolOptions(): Promise<AvatarToolOption[]> {
	const builtinTools = getBuiltinToolDefinitions()
		.filter((tool) => tool.type === "function")
		.map((tool) => ({
			name: tool.function.name,
			description: tool.function.description ?? "",
			source: "builtin" as const,
		}))
		.sort((a, b) => a.name.localeCompare(b.name))

	return builtinTools
}

function avatarTaskOptions(): AvatarTaskOption[] {
	return listTasks()
		.map((task) => ({ id: task.id, name: task.name }))
		.sort((a, b) => a.name.localeCompare(b.name))
}

function stringValue(value: unknown, fallback: string): string {
	return typeof value === "string" && value.trim() ? value.trim() : fallback
}

function intensityValue(value: unknown, fallback: number): number {
	if (typeof value !== "number" || !Number.isFinite(value)) return fallback
	return Math.max(0, Math.min(1, value))
}

function nonNegativeNumber(value: unknown, fallback: number): number {
	if (typeof value !== "number" || !Number.isFinite(value)) return fallback
	return Math.max(0, value)
}

function holdSecondsValue(value: unknown, fallback: number): number {
	if (typeof value !== "number" || !Number.isFinite(value)) return fallback
	return value === -1 ? -1 : Math.max(0, value)
}

function integerValue(value: unknown, fallback: number): number {
	if (typeof value !== "number" || !Number.isFinite(value)) return fallback
	return Math.floor(value)
}

function restoreTarget(value: unknown): AvatarRestoreTarget {
	return value === "idle" || value === "none" || value === "previous" ? value : "previous"
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value)
}
