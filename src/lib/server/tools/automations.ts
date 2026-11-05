import { currentUserId } from "$lib/server/core/users"
import {
	AUTOMATION_AUTHORITIES,
	getAutomationStore,
	type AutomationActionInput,
	type AutomationAuthority,
	type AutomationRule,
	type AutomationRuleInput,
	type AutomationRulePatch,
	type AutomationRun,
	type AutomationStore,
	type AutomationTriggerInput,
} from "$lib/server/automations/store"
import { llmString } from "$lib/server/llm/strings"
import { requestAutomationScheduleRefresh } from "$lib/server/automations/reschedule-signal"
import { completeDateSchema, recurrenceSchema } from "./schedule-schema"
import { normalizeToolArguments } from "./argument-normalization"
import {
	optionalBooleanArg,
	optionalFiniteNumberArg,
	optionalStringArg,
	requiredStringArg,
	type BuiltinTool,
} from "./types"
interface AutomationAddArgs {
	name?: unknown
	trigger?: unknown
	action?: unknown
	authority?: unknown
	enabled?: unknown
	cooldown_minutes?: unknown
	retention_days?: unknown
}
interface AutomationChangeArgs extends Partial<AutomationAddArgs> {
	id?: unknown
	expected_revision?: unknown
}
interface AutomationArchiveArgs {
	id?: unknown
	expected_revision?: unknown
	restore?: unknown
}
interface AutomationQueryArgs {
	query?: unknown
	archived?: unknown
}
interface AutomationHistoryArgs {
	id?: unknown
	limit?: unknown
	after_id?: unknown
}
interface OpenAutomationRunsArgs {
	limit?: unknown
}
function exactArgs(args: object, allowed: string[]): void {
	for (const key of Object.keys(args)) if (!allowed.includes(key)) throw new Error("automation_field_invalid: " + key)
}
const addFields = ["name", "trigger", "action", "authority", "enabled", "cooldown_minutes", "retention_days"]
export function getAutomation(id: unknown, store: AutomationStore = getAutomationStore()) {
	const rule = store.getRule(requiredStringArg(id, "id"))
	if (!rule) throw new Error("automation_not_found")
	return publicRule(rule)
}
export async function addAutomation(args: AutomationAddArgs, store: AutomationStore = getAutomationStore()) {
	exactArgs(args, addFields)
	const input: AutomationRuleInput = {
		name: requiredStringArg(args.name, "name"),
		trigger: normalizeToolArguments(
			objectArg(args.trigger, "trigger"),
			triggerSchema,
		) as unknown as AutomationTriggerInput,
		action: normalizeToolArguments(
			objectArg(args.action, "action"),
			actionSchema,
		) as unknown as AutomationActionInput,
		authority: authorityArg(args.authority),
		createdBy: "user:" + currentUserId() + ":assistant",
	}
	if (args.enabled !== undefined) input.enabled = optionalBooleanArg(args.enabled, "enabled")
	if (args.cooldown_minutes !== undefined) input.cooldownMs = minutesArg(args.cooldown_minutes)
	if (args.retention_days !== undefined) input.retentionDays = integerArg(args.retention_days, "retention_days")
	const created = await store.createRule(input)
	requestAutomationScheduleRefresh()
	return publicRule(created)
}
export async function changeAutomation(args: AutomationChangeArgs, store: AutomationStore = getAutomationStore()) {
	exactArgs(args, [...addFields, "id", "expected_revision"])
	const id = requiredStringArg(args.id, "id"),
		expectedRevision = integerArg(args.expected_revision, "expected_revision")
	if (!store.getRule(id)) throw new Error("automation_not_found")
	const patch: AutomationRulePatch = {}
	if (args.name !== undefined) patch.name = requiredStringArg(args.name, "name")
	if (args.enabled !== undefined) patch.enabled = optionalBooleanArg(args.enabled, "enabled")
	if (args.trigger !== undefined)
		patch.trigger = normalizeToolArguments(
			objectArg(args.trigger, "trigger"),
			triggerSchema,
		) as unknown as AutomationTriggerInput
	if (args.action !== undefined)
		patch.action = normalizeToolArguments(
			objectArg(args.action, "action"),
			actionSchema,
		) as unknown as AutomationActionInput
	if (args.authority !== undefined) patch.authority = authorityArg(args.authority)
	if (args.cooldown_minutes !== undefined) patch.cooldownMs = minutesArg(args.cooldown_minutes)
	if (args.retention_days !== undefined) patch.retentionDays = integerArg(args.retention_days, "retention_days")
	const updated = await store.updateRule(id, patch, expectedRevision)
	requestAutomationScheduleRefresh()
	return publicRule(updated)
}
export function archiveAutomation(args: AutomationArchiveArgs, store: AutomationStore = getAutomationStore()) {
	exactArgs(args, ["id", "expected_revision", "restore"])
	const id = requiredStringArg(args.id, "id"),
		revision = integerArg(args.expected_revision, "expected_revision")
	const rule =
		args.restore !== undefined && optionalBooleanArg(args.restore, "restore") === true
			? store.restoreRule(id, revision)
			: store.archiveRule(id, revision)
	requestAutomationScheduleRefresh()
	return publicRule(rule)
}
export function queryAutomations(args: AutomationQueryArgs, store: AutomationStore = getAutomationStore()) {
	exactArgs(args, ["query", "archived"])
	const query = optionalStringArg(args.query, "query")?.trim().toLocaleLowerCase() ?? ""
	return store
		.listRules({ archived: archivedArg(args.archived) })
		.filter(
			(rule) =>
				!query ||
				[rule.name, JSON.stringify(rule.trigger), JSON.stringify(rule.action)].some((value) =>
					value.toLocaleLowerCase().includes(query),
				),
		)
		.map(publicRule)
}
export function automationHistory(args: AutomationHistoryArgs, store: AutomationStore = getAutomationStore()) {
	exactArgs(args, ["id", "limit", "after_id"])
	return store
		.listRuns(
			requiredStringArg(args.id, "id"),
			args.limit === undefined ? 50 : integerArg(args.limit, "limit"),
			args.after_id === undefined ? undefined : requiredStringArg(args.after_id, "after_id"),
		)
		.map(publicAutomationRun)
}
export function openAutomationRuns(args: OpenAutomationRunsArgs = {}, store: AutomationStore = getAutomationStore()) {
	exactArgs(args, ["limit"])
	const limit = args.limit === undefined ? 100 : integerArg(args.limit, "limit")
	if (limit > 500) throw new Error("automation_run_limit_invalid")
	return store.listOpenRuns({ limit }).map(publicAutomationRun)
}
export function publicAutomationRun(run: AutomationRun) {
	return {
		id: run.id,
		rule_id: run.ruleId,
		rule_name: run.ruleName,
		rule_revision: run.ruleRevision,
		trigger_event_id: run.triggerEventId,
		trigger_kind: run.triggerKind,
		authority: run.authority,
		status: run.status,
		created_at: run.createdAt,
		completed_at: run.completedAt,
		result: run.result,
		error: run.error,
	}
}
function publicRule(rule: AutomationRule) {
	return {
		id: rule.id,
		name: rule.name,
		enabled: rule.enabled,
		trigger: rule.trigger,
		action: rule.action,
		authority: rule.authority,
		cooldown_minutes: rule.cooldownMs / 60000,
		retention_days: rule.retentionDays,
		created_by: rule.createdBy,
		created_at: rule.createdAt,
		updated_at: rule.updatedAt,
		revision: rule.revision,
		archived_at: rule.archivedAt,
		last_fired_at: rule.lastFiredAt,
	}
}
const authoritySchema = { type: "string", enum: AUTOMATION_AUTHORITIES } as const
const stringsSchema = { type: "array", items: { type: "string" } } as const
const triggerSchema = {
	type: "object",
	properties: {
		kind: { type: "string", enum: ["time", "calendar", "todo", "clara"] },
		at: completeDateSchema,
		recurrence: { anyOf: [recurrenceSchema, { type: "null" }] },
		event: { type: "string", enum: ["created", "updated", "deleted", "starting", "completed", "reopened", "due"] },
		minutesBefore: { type: "integer" },
		todoId: { type: "integer" },
		query: { type: "string" },
		tags: stringsSchema,
		eventTypes: stringsSchema,
	},
} as const
const actionSchema = {
	type: "object",
	properties: {
		kind: { type: "string", enum: ["record", "notify", "todo_create", "ask_clara"] },
		title: { type: "string" },
		body: { type: "string" },
		destination: { type: "string" },
		description: { type: "string" },
		prompt: { type: "string" },
		tags: stringsSchema,
	},
} as const

export const automationTools: BuiltinTool[] = [
	{
		name: "automation_add",
		definition: {
			type: "function",
			function: {
				name: "automation_add",
				description: "",
				parameters: {
					type: "object",
					additionalProperties: false,
					properties: {
						name: { type: "string", description: "" },
						trigger: { ...triggerSchema, description: "" },
						action: { ...actionSchema, description: "" },
						authority: { ...authoritySchema, description: "" },
						enabled: { type: "boolean", description: "" },
						cooldown_minutes: { type: "integer", minimum: 0, maximum: 43200, description: "" },
						retention_days: { type: "integer", minimum: 1, maximum: 3650, description: "" },
					},
					required: ["name", "trigger", "action", "authority"],
				},
			},
		},
		execute: async (args) => {
			const rule = await addAutomation(args)
			return { ok: true, text: llmString("tool_results.automation.created", { id: rule.id }), data: { rule } }
		},
	},
	{
		name: "automation_change",
		definition: {
			type: "function",
			function: {
				name: "automation_change",
				description: "",
				parameters: {
					type: "object",
					additionalProperties: false,
					properties: {
						id: { type: "string", description: "" },
						expected_revision: { type: "integer", minimum: 1, description: "" },
						name: { type: "string", description: "" },
						trigger: { ...triggerSchema, description: "" },
						action: { ...actionSchema, description: "" },
						authority: { ...authoritySchema, description: "" },
						enabled: { type: "boolean", description: "" },
						cooldown_minutes: { type: "integer", minimum: 0, maximum: 43200, description: "" },
						retention_days: { type: "integer", minimum: 1, maximum: 3650, description: "" },
					},
					required: ["id", "expected_revision"],
				},
			},
		},
		execute: async (args) => {
			const rule = await changeAutomation(args)
			return { ok: true, text: llmString("tool_results.automation.changed", { id: rule.id }), data: { rule } }
		},
	},
	{
		name: "automation_archive",
		definition: {
			type: "function",
			function: {
				name: "automation_archive",
				description: "",
				parameters: {
					type: "object",
					additionalProperties: false,
					properties: {
						id: { type: "string", description: "" },
						expected_revision: { type: "integer", minimum: 1, description: "" },
						restore: { type: "boolean", description: "" },
					},
					required: ["id", "expected_revision"],
				},
			},
		},
		execute: (args) => {
			const rule = archiveAutomation(args)
			return {
				ok: true,
				text: llmString(
					rule.archived_at === null ? "tool_results.automation.restored" : "tool_results.automation.archived",
					{ id: rule.id },
				),
				data: { rule },
			}
		},
	},
	{
		name: "automation_query",
		definition: {
			type: "function",
			function: {
				name: "automation_query",
				description: "",
				parameters: {
					type: "object",
					additionalProperties: false,
					properties: {
						query: { type: "string", description: "" },
						archived: { type: "string", enum: ["active", "archived", "all"], description: "" },
					},
				},
			},
		},
		execute: (args) => {
			const rules = queryAutomations(args)
			return {
				ok: true,
				text: llmString("tool_results.automation.query", { count: rules.length }),
				data: { rules },
			}
		},
	},
	{
		name: "automation_history",
		definition: {
			type: "function",
			function: {
				name: "automation_history",
				description: "",
				parameters: {
					type: "object",
					additionalProperties: false,
					properties: {
						id: { type: "string", description: "" },
						limit: { type: "integer", minimum: 1, maximum: 500, description: "" },
						after_id: { type: "string", description: "" },
					},
					required: ["id"],
				},
			},
		},
		execute: (args) => {
			const runs = automationHistory(args)
			return {
				ok: true,
				text: llmString("tool_results.automation.history", { count: runs.length }),
				data: { runs },
			}
		},
	},
]

function authorityArg(value: unknown): AutomationAuthority {
	const authority = requiredStringArg(value, "authority") as AutomationAuthority
	if (!AUTOMATION_AUTHORITIES.includes(authority)) throw new Error("automation_authority_invalid")
	return authority
}

function objectArg(value: unknown, field: string): Record<string, unknown> {
	if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(`${field}_invalid`)
	return value as Record<string, unknown>
}

function integerArg(value: unknown, field: string): number {
	const parsed = optionalFiniteNumberArg(value, field)
	if (parsed === undefined || !Number.isSafeInteger(parsed) || parsed < 1) throw new Error(`${field}_invalid`)
	return parsed
}

function minutesArg(value: unknown): number {
	const minutes = optionalFiniteNumberArg(value, "cooldown_minutes")
	if (minutes === undefined || !Number.isSafeInteger(minutes) || minutes < 0 || minutes > 43_200) {
		throw new Error("cooldown_minutes_invalid")
	}
	return minutes * 60_000
}

function archivedArg(value: unknown): boolean | "all" {
	if (value === undefined || value === "active") return false
	if (value === "archived") return true
	if (value === "all") return "all"
	throw new Error("archived_invalid")
}
