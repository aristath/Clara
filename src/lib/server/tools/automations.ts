import { currentUserId } from "$lib/server/core/users"
import { getAppHandle, type AppHandle } from "$lib/server/core/app-store"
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
import { requestAutomationReschedule } from "$lib/server/automations/scheduler"
import { optionalPhoneDeviceId, resolvePhoneDevice } from "./phone-device"
import { phoneDeviceTools } from "./phone-device"
import { phoneContactTools } from "./phone-contacts"
import { PHONE_HEALTH_VALUES_SCHEMA } from "../phone-health/write"
import { PHONE_HEALTH_RECORDS } from "../phone-health/catalog"
import { dueAtSchema, recurrenceSchema } from "./todos"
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
	device_id?: unknown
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
	device_id?: unknown
}

interface AutomationHistoryArgs {
	id?: unknown
	limit?: unknown
	after_id?: unknown
}

interface OpenAutomationRunsArgs {
	device_id?: unknown
	limit?: unknown
}

export function getAutomation(
	id: unknown,
	userId = currentUserId(),
	app: AppHandle = getAppHandle(),
	store: AutomationStore = getAutomationStore(),
) {
	const rule = store.getRule(requiredStringArg(id, "id"))
	if (!rule) throw new Error("automation_not_found")
	return publicRule(rule, pairedDeviceId(rule.devicePubkey, userId, app))
}

export function addAutomation(
	args: AutomationAddArgs,
	userId = currentUserId(),
	app: AppHandle = getAppHandle(),
	store: AutomationStore = getAutomationStore(),
) {
	const trigger = normalizeToolArguments(
		objectArg(args.trigger, "trigger"),
		triggerSchema,
	) as unknown as AutomationTriggerInput
	const action = normalizeToolArguments(
		objectArg(args.action, "action"),
		actionSchema,
	) as unknown as AutomationActionInput
	const device = automationDevice(args.device_id, trigger, action, userId, app)
	const input: AutomationRuleInput = {
		name: requiredStringArg(args.name, "name"),
		trigger,
		action,
		authority: authorityArg(args.authority),
		devicePubkey: device?.pubkey ?? null,
		createdBy: `user:${userId}:assistant`,
	}
	if (args.enabled !== undefined) input.enabled = optionalBooleanArg(args.enabled, "enabled")
	if (args.cooldown_minutes !== undefined) input.cooldownMs = minutesArg(args.cooldown_minutes)
	if (args.retention_days !== undefined) input.retentionDays = integerArg(args.retention_days, "retention_days")
	const created = store.createRule(input)
	requestAutomationReschedule()
	return publicRule(created, device?.id)
}

export function changeAutomation(
	args: AutomationChangeArgs,
	userId = currentUserId(),
	app: AppHandle = getAppHandle(),
	store: AutomationStore = getAutomationStore(),
) {
	const id = requiredStringArg(args.id, "id")
	const expectedRevision = integerArg(args.expected_revision, "expected_revision")
	const current = store.getRule(id)
	if (!current) throw new Error("automation_not_found")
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

	const effectiveTrigger = patch.trigger ?? (current.trigger as unknown as AutomationTriggerInput)
	const effectiveAction = patch.action ?? (current.action as unknown as AutomationActionInput)
	const requestedDeviceId = args.device_id === null ? null : optionalPhoneDeviceId(args.device_id)
	if (typeof requestedDeviceId === "number") {
		patch.devicePubkey = resolvePhoneDevice(requestedDeviceId, userId, app).pubkey
	} else if (requestedDeviceId === null) {
		if (requiresPhone(effectiveTrigger, effectiveAction)) throw new Error("automation_device_required")
		patch.devicePubkey = null
	} else if (requiresPhone(effectiveTrigger, effectiveAction)) {
		if (current.devicePubkey === null) patch.devicePubkey = resolvePhoneDevice(undefined, userId, app).pubkey
	}
	const updated = store.updateRule(id, patch, expectedRevision)
	requestAutomationReschedule()
	return publicRule(updated, pairedDeviceId(updated.devicePubkey, userId, app))
}

export function archiveAutomation(
	args: AutomationArchiveArgs,
	userId = currentUserId(),
	app: AppHandle = getAppHandle(),
	store: AutomationStore = getAutomationStore(),
) {
	const id = requiredStringArg(args.id, "id")
	const expectedRevision = integerArg(args.expected_revision, "expected_revision")
	const restored = args.restore === undefined ? false : optionalBooleanArg(args.restore, "restore") === true
	const rule = restored ? store.restoreRule(id, expectedRevision) : store.archiveRule(id, expectedRevision)
	requestAutomationReschedule()
	return publicRule(rule, pairedDeviceId(rule.devicePubkey, userId, app))
}

export function queryAutomations(
	args: AutomationQueryArgs,
	userId = currentUserId(),
	app: AppHandle = getAppHandle(),
	store: AutomationStore = getAutomationStore(),
) {
	const archived = archivedArg(args.archived)
	const query = optionalStringArg(args.query, "query")?.trim().toLocaleLowerCase() ?? ""
	const selectedDevice = optionalPhoneDeviceId(args.device_id)
	const device = selectedDevice === undefined ? null : resolvePhoneDevice(selectedDevice, userId, app)
	return store
		.listRules({ archived })
		.filter((rule) => device === null || rule.devicePubkey === device.pubkey)
		.filter(
			(rule) =>
				!query ||
				[rule.name, JSON.stringify(rule.trigger), JSON.stringify(rule.action)].some((value) =>
					value.toLocaleLowerCase().includes(query),
				),
		)
		.map((rule) => publicRule(rule, pairedDeviceId(rule.devicePubkey, userId, app)))
}

export function automationHistory(args: AutomationHistoryArgs, store: AutomationStore = getAutomationStore()) {
	const id = requiredStringArg(args.id, "id")
	const limit = args.limit === undefined ? 50 : integerArg(args.limit, "limit")
	const afterId = args.after_id === undefined ? undefined : requiredStringArg(args.after_id, "after_id")
	return store.listRuns(id, limit, afterId).map((run) => publicAutomationRun(run))
}

export function openAutomationRuns(
	args: OpenAutomationRunsArgs = {},
	userId = currentUserId(),
	app: AppHandle = getAppHandle(),
	store: AutomationStore = getAutomationStore(),
) {
	const limit = args.limit === undefined ? 100 : integerArg(args.limit, "limit")
	if (limit > 500) throw new Error("automation_run_limit_invalid")
	const selectedDevice = optionalPhoneDeviceId(args.device_id)
	const device = selectedDevice === undefined ? null : resolvePhoneDevice(selectedDevice, userId, app)
	return store
		.listOpenRuns({ ...(device ? { devicePubkey: device.pubkey } : {}), limit })
		.map((run) => publicAutomationRun(run, userId, app))
}

export function publicAutomationRun(run: AutomationRun, userId = currentUserId(), app?: AppHandle) {
	const deviceId =
		run.devicePubkey === null ? undefined : pairedDeviceId(run.devicePubkey, userId, app ?? getAppHandle())
	return {
		id: run.id,
		rule_id: run.ruleId,
		rule_name: run.ruleName,
		rule_revision: run.ruleRevision,
		device_id: deviceId ?? null,
		device_scoped: run.devicePubkey !== null,
		device_available: run.devicePubkey === null || deviceId !== undefined,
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

const authoritySchema = { type: "string", enum: AUTOMATION_AUTHORITIES } as const
const stringsSchema = { type: "array", items: { type: "string" } } as const
const triggerSchema = {
	type: "object",
	properties: {
		kind: {
			type: "string",
			enum: [
				"time",
				"calendar",
				"todo",
				"notification",
				"location",
				"activity",
				"charging",
				"connectivity",
				"health",
				"clara",
			],
		},
		at: dueAtSchema,
		recurrence: { anyOf: [recurrenceSchema, { type: "null" }] },
		event: {
			type: "string",
			enum: ["created", "updated", "deleted", "starting", "completed", "reopened", "due", "posted", "removed"],
		},
		transition: { type: "string", enum: ["enter", "exit", "dwell"] },
		state: { type: "string", enum: ["connected", "disconnected", "online", "offline"] },
		minutesBefore: { type: "integer" },
		todoId: { type: "integer" },
		batteryPercent: { type: "integer" },
		query: { type: "string" },
		placeId: { type: "string" },
		calendarIds: stringsSchema,
		tags: stringsSchema,
		packageNames: stringsSchema,
		channelIds: stringsSchema,
		categories: stringsSchema,
		eventTypes: stringsSchema,
		activities: {
			type: "array",
			items: { type: "string", enum: ["stationary", "walking", "running", "cycling", "driving"] },
		},
		networkTypes: {
			type: "array",
			items: { type: "string", enum: ["wifi", "cellular", "ethernet", "vpn", "other"] },
		},
		recordTypes: {
			type: "array",
			items: { type: "string", enum: PHONE_HEALTH_RECORDS.map((record) => record.id) },
		},
	},
} as const

// Automation phone requests use the same fields as phone tools, in camelCase.
// Their validators still enforce each command kind and its authority.
function camelCaseSchema(schema: unknown): unknown {
	if (!schema || typeof schema !== "object" || Array.isArray(schema)) return schema
	const result = { ...schema } as Record<string, unknown>
	const camelCase = (key: string) => key.replace(/_([a-z])/g, (_match, character: string) => character.toUpperCase())
	if (result.properties && typeof result.properties === "object" && !Array.isArray(result.properties)) {
		result.properties = Object.fromEntries(
			Object.entries(result.properties).map(([key, property]) => [camelCase(key), camelCaseSchema(property)]),
		)
	}
	if (Array.isArray(result.required))
		result.required = result.required.map((key: unknown) => (typeof key === "string" ? camelCase(key) : key))
	if (result.items) result.items = camelCaseSchema(result.items)
	for (const keyword of ["anyOf", "oneOf", "allOf"]) {
		if (Array.isArray(result[keyword])) result[keyword] = (result[keyword] as unknown[]).map(camelCaseSchema)
	}
	return result
}

const contactCreateDefinition = phoneContactTools.find((tool) => tool.name === "phone_contact_create")?.definition
const contactDraftSchema = camelCaseSchema({
	type: "object",
	properties:
		contactCreateDefinition?.type === "function" ? contactCreateDefinition.function.parameters?.properties : {},
})
const phoneRequestVariants: Record<string, unknown>[] = [...phoneDeviceTools, ...phoneContactTools].flatMap((tool) => {
	if (tool.definition.type !== "function") return []
	if (tool.name === "phone_device_list" || tool.name.endsWith("_command_status")) return []
	if (
		tool.name.startsWith("phone_contact_") &&
		!["phone_contact_create", "phone_contact_edit", "phone_contact_delete", "phone_contact_open"].includes(
			tool.name,
		)
	)
		return []
	if (tool.name === "phone_person_link") return []
	const parameters = tool.definition.function.parameters
	const aliases: Record<string, string> = {
		phone_accessibility_run: "accessibility_workflow",
		phone_navigation_open: "navigation_prepare",
	}
	const kind = aliases[tool.name] ?? tool.name.replace(/^phone_/, "")
	const schema = camelCaseSchema({ type: "object", properties: parameters?.properties ?? {} }) as {
		properties: Record<string, unknown>
	}
	const properties =
		tool.name === "phone_contact_create" ||
		tool.name === "phone_contact_edit" ||
		tool.name === "phone_contact_delete"
			? {}
			: schema.properties
	delete properties.deviceId
	if (kind === "alarm_set") {
		delete properties.minute
		delete properties.repeatDays
		properties.minutes = { type: "integer" }
		properties.days = { type: "array", items: { type: "integer" } }
	}
	if (["contact_create", "contact_edit"].includes(kind)) properties.draft = contactDraftSchema
	if (["contact_open", "contact_edit", "contact_delete"].includes(kind)) properties.contactId = { type: "string" }
	if (["contact_edit", "contact_delete"].includes(kind)) properties.expectedProviderFingerprint = { type: "string" }
	return [
		{
			type: "object",
			properties: {
				...properties,
				kind: { type: "string", enum: [kind] },
			},
			required: ["kind"],
		},
	]
})
phoneRequestVariants.push({
	type: "object",
	properties: {
		kind: { type: "string", enum: ["health_write"] },
		record: {
			type: "object",
			properties: {
				recordType: { type: "string", enum: PHONE_HEALTH_RECORDS.map((record) => record.id) },
				time: { type: "integer" },
				startTime: { type: "integer" },
				endTime: { type: "integer" },
				values: PHONE_HEALTH_VALUES_SCHEMA,
			},
		},
	},
	required: ["kind"],
})

const actionSchema = {
	type: "object",
	properties: {
		kind: { type: "string", enum: ["record", "notify", "todo_create", "ask_clara", "phone_command"] },
		title: { type: "string" },
		body: { type: "string" },
		destination: { type: "string" },
		description: { type: "string" },
		prompt: { type: "string" },
		tags: stringsSchema,
		request: { anyOf: phoneRequestVariants },
	},
} as const
const deviceIdSchema = { anyOf: [{ type: "integer", minimum: 1 }, { type: "null" }] } as const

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
						device_id: { ...deviceIdSchema, description: "" },
						enabled: { type: "boolean", description: "" },
						cooldown_minutes: { type: "integer", minimum: 0, maximum: 43_200, description: "" },
						retention_days: { type: "integer", minimum: 1, maximum: 3_650, description: "" },
					},
					required: ["name", "trigger", "action", "authority"],
				},
			},
		},
		execute: (args) => {
			const rule = addAutomation(args)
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
						device_id: { ...deviceIdSchema, description: "" },
						enabled: { type: "boolean", description: "" },
						cooldown_minutes: { type: "integer", minimum: 0, maximum: 43_200, description: "" },
						retention_days: { type: "integer", minimum: 1, maximum: 3_650, description: "" },
					},
					required: ["id", "expected_revision"],
				},
			},
		},
		execute: (args) => {
			const rule = changeAutomation(args)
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
						device_id: { ...deviceIdSchema, description: "" },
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

function automationDevice(
	value: unknown,
	trigger: AutomationTriggerInput,
	action: AutomationActionInput,
	userId: string,
	app: AppHandle,
) {
	if (value === null && requiresPhone(trigger, action)) throw new Error("automation_device_required")
	const requested = optionalPhoneDeviceId(value)
	if (requested !== undefined) return resolvePhoneDevice(requested, userId, app)
	return requiresPhone(trigger, action) ? resolvePhoneDevice(undefined, userId, app) : null
}

function requiresPhone(trigger: { kind: string }, action: { kind: string }): boolean {
	return (
		["notification", "location", "activity", "charging", "connectivity", "health"].includes(trigger.kind) ||
		action.kind === "phone_command"
	)
}

function pairedDeviceId(pubkey: string | null, userId: string, app: AppHandle): number | undefined {
	if (pubkey === null) return undefined
	return app.listDevices(userId).find((device) => !device.revoked && device.pubkey === pubkey)?.id
}

function publicRule(rule: AutomationRule, deviceId?: number) {
	return {
		id: rule.id,
		name: rule.name,
		enabled: rule.enabled,
		device_id: deviceId ?? null,
		device_scoped: rule.devicePubkey !== null,
		device_available: rule.devicePubkey === null || deviceId !== undefined,
		trigger: rule.trigger,
		action: rule.action,
		authority: rule.authority,
		cooldown_minutes: rule.cooldownMs / 60_000,
		retention_days: rule.retentionDays,
		created_by: rule.createdBy,
		created_at: rule.createdAt,
		updated_at: rule.updatedAt,
		revision: rule.revision,
		archived_at: rule.archivedAt,
		last_fired_at: rule.lastFiredAt,
	}
}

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
