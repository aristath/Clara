import { existsSync } from "node:fs"
import { join } from "node:path"
import { currentUserId, userDataDir, sanitizeUserId } from "../core/users"
import { publishSyncAvailable } from "../sync/change-signal"
import { automationFiles, type AutomationFiles } from "./files"
import { randomUUID } from "node:crypto"
import { datePartsToEpochMs, normalizeRecurrenceRule, type JsonObject } from "$lib/server/events/store"
import {
	normalizePhoneDeviceCommandRequest,
	type PhoneDeviceCommandKind,
	type PhoneDeviceCommandRequest,
} from "$lib/server/phone-device/commands"
import { phoneHealthRecordDefinition } from "$lib/server/phone-health/catalog"

export const AUTOMATION_AUTHORITIES = [
	"observation",
	"recommendation",
	"preparation",
	"confirmation",
	"execution",
] as const

export type AutomationAuthority = (typeof AUTOMATION_AUTHORITIES)[number]
export type AutomationTriggerKind =
	| "time"
	| "calendar"
	| "todo"
	| "notification"
	| "location"
	| "activity"
	| "charging"
	| "connectivity"
	| "health"
	| "clara"
export type AutomationActionKind = "record" | "notify" | "todo_create" | "ask_clara" | "phone_command"
export type AutomationRunStatus =
	| "observed"
	| "recommended"
	| "prepared"
	| "pending_confirmation"
	| "pending_execution"
	| "executed"
	| "denied"
	| "skipped"
	| "failed"
	| "cancelled"

export interface AutomationDateParts extends JsonObject {
	year: number
	month: number
	day: number
	hour?: number
	minute?: number
	second?: number
	timeZone: string
}

export type AutomationTriggerInput =
	| { kind: "time"; at: AutomationDateParts; recurrence?: JsonObject | null }
	| {
			kind: "calendar"
			event: "created" | "updated" | "deleted" | "starting"
			minutesBefore?: number
			query?: string
			calendarIds?: string[]
	  }
	| {
			kind: "todo"
			event: "created" | "updated" | "completed" | "reopened" | "due"
			minutesBefore?: number
			todoId?: number
			tags?: string[]
	  }
	| {
			kind: "notification"
			event: "posted" | "updated" | "removed"
			packageNames?: string[]
			channelIds?: string[]
			categories?: string[]
			query?: string
	  }
	| { kind: "location"; transition: "enter" | "exit" | "dwell"; placeId: string }
	| {
			kind: "activity"
			transition: "enter" | "exit"
			activities: ("stationary" | "walking" | "running" | "cycling" | "driving")[]
	  }
	| { kind: "charging"; state: "connected" | "disconnected"; batteryPercent?: number }
	| {
			kind: "connectivity"
			state: "online" | "offline"
			networkTypes?: ("wifi" | "cellular" | "ethernet" | "vpn" | "other")[]
	  }
	| { kind: "health"; event: "created" | "updated"; recordTypes: string[] }
	| { kind: "clara"; eventTypes: string[] }

export type AutomationActionInput =
	| { kind: "record" }
	| { kind: "notify"; title: string; body: string; destination?: string }
	| { kind: "todo_create"; title: string; description?: string; tags?: string[] }
	| { kind: "ask_clara"; prompt: string }
	| { kind: "phone_command"; request: PhoneDeviceCommandRequest }

export interface AutomationRuleInput {
	id?: string
	name: string
	enabled?: boolean
	devicePubkey?: string | null
	trigger: AutomationTriggerInput
	action: AutomationActionInput
	authority: AutomationAuthority
	cooldownMs?: number
	retentionDays?: number
	createdBy?: string
}

export interface AutomationRulePatch {
	name?: string
	enabled?: boolean
	devicePubkey?: string | null
	trigger?: AutomationTriggerInput
	action?: AutomationActionInput
	authority?: AutomationAuthority
	cooldownMs?: number
	retentionDays?: number
}

export interface AutomationRule {
	id: string
	name: string
	enabled: boolean
	devicePubkey: string | null
	trigger: Record<string, unknown>
	action: Record<string, unknown>
	authority: AutomationAuthority
	cooldownMs: number
	retentionDays: number
	createdBy: string
	createdAt: number
	updatedAt: number
	revision: number
	archivedAt: number | null
	lastFiredAt: number | null
}

export interface AutomationRun {
	id: string
	ruleId: string
	ruleName: string
	ruleRevision: number
	devicePubkey: string | null
	triggerEventId: string
	triggerKind: AutomationTriggerKind
	triggerPayload: Record<string, unknown>
	action: Record<string, unknown>
	authority: AutomationAuthority
	status: AutomationRunStatus
	createdAt: number
	completedAt: number | null
	result: Record<string, unknown> | null
	error: string | null
}

export interface AutomationStore {
	userId: string
	files: AutomationFiles
	atomic<T>(fn: () => T): T
	putRun(run: AutomationRun): void
	putRule(rule: AutomationRule): void
	findRunForEvent(ruleId: string, eventId: string): AutomationRun | null
	createRule(input: AutomationRuleInput, now?: number): AutomationRule
	updateRule(id: string, patch: AutomationRulePatch, expectedRevision: number, now?: number): AutomationRule
	archiveRule(id: string, expectedRevision: number, now?: number): AutomationRule
	restoreRule(id: string, expectedRevision: number, now?: number): AutomationRule
	getRule(id: string): AutomationRule | null
	listRules(options?: { archived?: boolean | "all"; devicePubkey?: string }): AutomationRule[]
	beginRun(
		ruleId: string,
		triggerEventId: string,
		triggerPayload: Record<string, unknown>,
		now?: number,
	): { run: AutomationRun; duplicate: boolean } | null
	completeRun(
		runId: string,
		status: Exclude<AutomationRunStatus, "observed" | "prepared" | "pending_confirmation" | "pending_execution">,
		result?: Record<string, unknown> | null,
		error?: string | null,
		now?: number,
	): AutomationRun
	annotateRun(runId: string, result: Record<string, unknown>): AutomationRun
	approveRun(runId: string, approvedBy: string, now?: number): AutomationRun
	getRun(id: string): AutomationRun | null
	listRuns(ruleId: string, limit?: number, afterId?: string): AutomationRun[]
	listOpenRuns(options?: { devicePubkey?: string; limit?: number }): AutomationRun[]
	pruneRuns(now?: number): number
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const ANDROID_PACKAGE = /^[A-Za-z][A-Za-z0-9_]*(?:\.[A-Za-z0-9_]+)+$/
const EVENT_TYPE = /^[a-z][a-z0-9_.-]{0,99}$/
const MAX_NAME = 160
const MAX_TEXT = 4_000
const MAX_QUERY = 500
const MAX_DEVICE_KEY = 1_024
const MAX_CREATED_BY = 200
const MAX_FILTER_VALUES = 50
const MAX_COOLDOWN_MS = 30 * 24 * 60 * 60_000
const MAX_RETENTION_DAYS = 3_650
const MAX_TRIGGER_PAYLOAD_BYTES = 256 * 1024
const TERMINAL_STATUSES = new Set<AutomationRunStatus>([
	"observed",
	"recommended",
	"executed",
	"denied",
	"skipped",
	"failed",
	"cancelled",
])
const PHONE_TRIGGER_KINDS = new Set<AutomationTriggerKind>([
	"notification",
	"location",
	"activity",
	"charging",
	"connectivity",
	"health",
])
const AUTO_EXECUTABLE_PHONE_COMMANDS = new Set<PhoneDeviceCommandKind>([
	"flashlight_set",
	"volume_adjust",
	"media_control",
])

export function createAutomationStore(
	root = join(userDataDir(currentUserId()), "automations"),
	legacy?: string,
	userId = currentUserId(),
): AutomationStore {
	const files = automationFiles(root, legacy)
	files.subscribe((kind) => {
		if (kind === "rules" || kind === "grants") publishSyncAvailable(userId, "automationRules")
		if (kind === "runs") publishSyncAvailable(userId, "automationRuns")
	})
	const store: AutomationStore = {
		files,
		userId,
		atomic: <T>(fn: () => T) => files.atomic(fn),
		putRun(run) {
			files.put("runs", run.id, run as unknown as Record<string, unknown>, ["triggerPayload", "action", "result"])
		},
		putRule(rule) {
			files.put("rules", rule.id, rule as unknown as Record<string, unknown>, ["trigger", "action"])
		},
		findRunForEvent(ruleId, eventId) {
			const id = files.findEventRun(ruleId, eventId)
			return id ? this.getRun(id) : null
		},
		createRule(input, now = Date.now()) {
			return files.atomic(() => {
				files.assertAvailable()
				const id = automationId(input.id ?? randomUUID(), "automation_id_invalid")
				if (this.getRule(id)) throw new Error("automation_id_conflict")
				const normalized = normalizedRule(input, now)
				const rule: AutomationRule = {
					id,
					...normalized,
					createdAt: now,
					updatedAt: now,
					revision: 1,
					archivedAt: null,
					lastFiredAt: null,
				}
				this.putRule(rule)
				return rule
			})
		},
		updateRule(id, patch, expectedRevision, now = Date.now()) {
			return files.atomic(() => {
				const current = this.getRule(id)
				if (!current) throw new Error("automation_not_found")
				if (current.archivedAt !== null) throw new Error("automation_archived")
				if (current.revision !== revision(expectedRevision)) throw new Error("automation_revision_conflict")
				const next = {
					...current,
					...normalizedRulePatch(current, patch, now),
					updatedAt: now,
					revision: current.revision + 1,
				}
				this.putRule(next)
				return next
			})
		},
		archiveRule(id, expectedRevision, now = Date.now()) {
			return changeArchiveState(this, id, expectedRevision, now, true)
		},
		restoreRule(id, expectedRevision, now = Date.now()) {
			return changeArchiveState(this, id, expectedRevision, now, false)
		},
		getRule(id) {
			return files.read<AutomationRule>("rules", automationId(id, "automation_id_invalid"))
		},
		listRules(options = {}) {
			return files
				.metadata("rules")
				.filter(
					(row) =>
						(options.archived === "all" ||
							(options.archived === true ? row.archivedAt !== null : row.archivedAt === null)) &&
						(options.devicePubkey === undefined ||
							row.devicePubkey === deviceKey(options.devicePubkey, true)),
				)
				.sort((a, b) => Number(b.updatedAt) - Number(a.updatedAt) || binary(a.id, b.id))
				.map((row) => this.getRule(row.id)!)
		},
		beginRun(ruleId, triggerEventId, triggerPayload, now = Date.now()) {
			return files.atomic(() => {
				files.assertAvailable()
				const rule = this.getRule(ruleId)
				if (!rule) throw new Error("automation_not_found")
				if (!rule.enabled || rule.archivedAt !== null) return null
				const eventId = bounded(triggerEventId, 200, "automation_trigger_event_id_invalid"),
					payload = plainObject(triggerPayload, "automation_trigger_payload_invalid")
				if (Buffer.byteLength(JSON.stringify(payload), "utf8") > MAX_TRIGGER_PAYLOAD_BYTES)
					throw new Error("automation_trigger_payload_too_large")
				const existing = this.findRunForEvent(rule.id, eventId)
				if (existing) return { run: existing, duplicate: true }
				const cooldown = rule.lastFiredAt !== null && now - rule.lastFiredAt < rule.cooldownMs
				const run: AutomationRun = {
					id: randomUUID(),
					ruleId: rule.id,
					ruleName: rule.name,
					ruleRevision: rule.revision,
					devicePubkey: rule.devicePubkey,
					triggerEventId: eventId,
					triggerKind: triggerKind(rule.trigger),
					triggerPayload: payload,
					action: rule.action,
					authority: rule.authority,
					status: cooldown ? "skipped" : initialRunStatus(rule.authority),
					createdAt: now,
					completedAt: cooldown ? now : initialTerminalTime(rule.authority, now),
					result: null,
					error: cooldown ? "cooldown" : null,
				}
				this.putRun(run)
				if (run.completedAt === null)
					files.put("effects", JSON.stringify([run.id, "admission"]), {
						id: JSON.stringify([run.id, "admission"]),
						runId: run.id,
						kind: "admission",
						state: "ready",
						startedAt: now,
					})
				if (!cooldown) this.putRule({ ...rule, lastFiredAt: now })
				return { run, duplicate: false }
			})
		},
		completeRun(runId, status, result = null, error = null, now = Date.now()) {
			return files.atomic(() => {
				const id = automationId(runId, "automation_run_id_invalid")
				if (!TERMINAL_STATUSES.has(status)) throw new Error("automation_run_status_invalid")
				const normalizedResult = result === null ? null : plainObject(result, "automation_run_result_invalid"),
					normalizedError = error === null ? null : bounded(error, 1000, "automation_run_error_invalid"),
					current = this.getRun(id)
				if (!current) throw new Error("automation_run_not_found")
				if (current.completedAt !== null) {
					if (
						current.status === status &&
						resultMatches(current.result, normalizedResult) &&
						current.error === normalizedError
					)
						return current
					throw new Error("automation_run_already_completed")
				}
				const next = {
					...current,
					status,
					completedAt: now,
					result:
						normalizedResult === null
							? current.result
							: current.result === null
								? normalizedResult
								: { ...current.result, ...normalizedResult },
					error: normalizedError,
				}
				this.putRun(next)
				for (const effect of files.metadata("effects"))
					if (effect.runId === id) files.remove("effects", effect.id)
				return next
			})
		},
		annotateRun(runId, result) {
			return files.atomic(() => {
				const current = this.getRun(automationId(runId, "automation_run_id_invalid"))
				if (!current) throw new Error("automation_run_not_found")
				if (current.completedAt !== null) throw new Error("automation_run_already_completed")
				const next = {
					...current,
					result: { ...current.result, ...plainObject(result, "automation_run_result_invalid") },
				}
				this.putRun(next)
				return next
			})
		},
		approveRun(runId, approvedBy, now = Date.now()) {
			return files.atomic(() => {
				if (!Number.isSafeInteger(now) || now < 0) throw new Error("automation_timestamp_invalid")
				const actor = bounded(approvedBy, MAX_CREATED_BY, "automation_approved_by_invalid"),
					current = this.getRun(automationId(runId, "automation_run_id_invalid"))
				if (!current) throw new Error("automation_run_not_found")
				if (current.status !== "prepared" && current.status !== "pending_confirmation")
					throw new Error("automation_run_not_approvable")
				const next: AutomationRun = {
					...current,
					status: "pending_execution",
					result: { ...current.result, approval: { by: actor, at: now } },
				}
				this.putRun(next)
				return next
			})
		},
		getRun(id) {
			return files.read<AutomationRun>("runs", automationId(id, "automation_run_id_invalid"))
		},
		listRuns(ruleId, limit = 100, afterId) {
			checkLimit(limit)
			const id = automationId(ruleId, "automation_id_invalid")
			let rows = files
				.metadata("runs")
				.filter((row) => row.ruleId === id)
				.sort(runOrder)
			if (afterId) {
				const index = rows.findIndex((row) => row.id === afterId)
				if (index >= 0) rows = rows.slice(index + 1)
			}
			return rows.slice(0, limit).map((row) => this.getRun(row.id)!)
		},
		listOpenRuns(options = {}) {
			const limit = options.limit ?? 100
			checkLimit(limit)
			return files
				.metadata("runs", true)
				.filter(
					(row) =>
						["prepared", "pending_confirmation", "pending_execution"].includes(String(row.status)) &&
						(options.devicePubkey === undefined ||
							row.devicePubkey === null ||
							row.devicePubkey === deviceKey(options.devicePubkey, true)),
				)
				.sort(runOrder)
				.slice(0, limit)
				.map((row) => this.getRun(row.id)!)
		},
		pruneRuns(now = Date.now()) {
			return files.atomic(() => {
				let count = 0
				for (const row of files.metadata("runs")) {
					if (
						row.completedAt !== null &&
						Number(row.completedAt) <
							now - (this.getRule(String(row.ruleId))?.retentionDays ?? 30) * 86400000
					) {
						files.remove("runs", row.id)
						for (const effect of files.metadata("effects"))
							if (effect.runId === row.id) files.remove("effects", effect.id)
						count++
					}
				}
				return count
			})
		},
	}
	return store
}
const binary = (a: string, b: string) => Buffer.compare(Buffer.from(a), Buffer.from(b))
const runOrder = (a: Record<string, unknown>, b: Record<string, unknown>) =>
	Number(b.createdAt) - Number(a.createdAt) || binary(String(b.id), String(a.id))
function checkLimit(limit: number) {
	if (!Number.isSafeInteger(limit) || limit < 1 || limit > 500) throw new Error("automation_run_limit_invalid")
}
let testStore: AutomationStore | null = null
const userStores = new Map<string, AutomationStore>()
export function getAutomationStore(userId = currentUserId()): AutomationStore {
	if (testStore?.userId === sanitizeUserId(userId)) return testStore
	const id = sanitizeUserId(userId)
	let store = userStores.get(id)
	if (!store) {
		const directory = userDataDir(id)
		store = createAutomationStore(
			join(directory, "automations"),
			existsSync(join(directory, ".state.sqlite"))
				? join(directory, ".state.sqlite")
				: existsSync(join(directory, ".sessions.sqlite"))
					? join(directory, ".sessions.sqlite")
					: undefined,
			id,
		)
		userStores.set(id, store)
	}
	return store
}
export function __setAutomationStoreForTests(store: AutomationStore | null) {
	testStore = store
}
function changeArchiveState(
	store: AutomationStore,
	id: string,
	expectedRevision: number,
	now: number,
	archive: boolean,
): AutomationRule {
	return store.atomic(() => {
		const current = store.getRule(automationId(id, "automation_id_invalid"))
		if (!current) throw new Error("automation_not_found")
		if (current.revision !== revision(expectedRevision)) throw new Error("automation_revision_conflict")
		if ((current.archivedAt !== null) === archive) return current
		const next = { ...current, archivedAt: archive ? now : null, updatedAt: now, revision: current.revision + 1 }
		store.putRule(next)
		return next
	})
}
function normalizedRule(input: AutomationRuleInput, now: number) {
	if (!Number.isSafeInteger(now) || now < 0) throw new Error("automation_timestamp_invalid")
	const name = bounded(input.name, MAX_NAME, "automation_name_invalid")
	const enabled = input.enabled ?? true
	if (typeof enabled !== "boolean") throw new Error("automation_enabled_invalid")
	const authority = automationAuthority(input.authority)
	const trigger = normalizeTrigger(input.trigger)
	const action = normalizeAction(input.action, now)
	const devicePubkey = input.devicePubkey == null ? null : deviceKey(input.devicePubkey, true)
	if ((PHONE_TRIGGER_KINDS.has(triggerKind(trigger)) || action.kind === "phone_command") && !devicePubkey) {
		throw new Error("automation_device_required")
	}
	validateAuthority(authority, action)
	const cooldownMs = input.cooldownMs ?? 0
	if (!Number.isSafeInteger(cooldownMs) || cooldownMs < 0 || cooldownMs > MAX_COOLDOWN_MS) {
		throw new Error("automation_cooldown_invalid")
	}
	const retentionDays = input.retentionDays ?? 90
	if (!Number.isSafeInteger(retentionDays) || retentionDays < 1 || retentionDays > MAX_RETENTION_DAYS) {
		throw new Error("automation_retention_invalid")
	}
	const createdBy = bounded(input.createdBy ?? "user", MAX_CREATED_BY, "automation_created_by_invalid")
	return { name, enabled, devicePubkey, trigger, action, authority, cooldownMs, retentionDays, createdBy }
}

function normalizedRulePatch(current: AutomationRule, patch: AutomationRulePatch, now: number) {
	if (!Number.isSafeInteger(now) || now < 0) throw new Error("automation_timestamp_invalid")
	const name = patch.name === undefined ? current.name : bounded(patch.name, MAX_NAME, "automation_name_invalid")
	const enabled = patch.enabled ?? current.enabled
	if (typeof enabled !== "boolean") throw new Error("automation_enabled_invalid")
	const authority = patch.authority === undefined ? current.authority : automationAuthority(patch.authority)
	const trigger = patch.trigger === undefined ? current.trigger : normalizeTrigger(patch.trigger)
	const action = patch.action === undefined ? current.action : normalizeAction(patch.action, now)
	const devicePubkey =
		patch.devicePubkey === undefined
			? current.devicePubkey
			: patch.devicePubkey === null
				? null
				: deviceKey(patch.devicePubkey, true)
	if ((PHONE_TRIGGER_KINDS.has(triggerKind(trigger)) || action.kind === "phone_command") && !devicePubkey) {
		throw new Error("automation_device_required")
	}
	validateAuthority(authority, action)
	const cooldownMs = patch.cooldownMs ?? current.cooldownMs
	if (!Number.isSafeInteger(cooldownMs) || cooldownMs < 0 || cooldownMs > MAX_COOLDOWN_MS) {
		throw new Error("automation_cooldown_invalid")
	}
	const retentionDays = patch.retentionDays ?? current.retentionDays
	if (!Number.isSafeInteger(retentionDays) || retentionDays < 1 || retentionDays > MAX_RETENTION_DAYS) {
		throw new Error("automation_retention_invalid")
	}
	return {
		name,
		enabled,
		devicePubkey,
		trigger,
		action,
		authority,
		cooldownMs,
		retentionDays,
		createdBy: current.createdBy,
	}
}

function normalizeTrigger(input: AutomationTriggerInput): Record<string, unknown> {
	const value = plainObject(input, "automation_trigger_invalid")
	const kind = triggerKind(value)
	if (kind === "time") {
		rejectUnknown(value, ["kind", "at", "recurrence"], "automation_trigger_field_invalid")
		const at = normalizeDateParts(value.at)
		const recurrence = value.recurrence == null ? null : normalizeRecurrenceRule(value.recurrence)
		return { kind, at, recurrence }
	}
	if (kind === "calendar") {
		rejectUnknown(
			value,
			["kind", "event", "minutesBefore", "query", "calendarIds"],
			"automation_trigger_field_invalid",
		)
		const event = oneOf(
			value.event,
			["created", "updated", "deleted", "starting"],
			"automation_calendar_event_invalid",
		)
		const minutesBefore = optionalInt(value.minutesBefore, 0, 43_200, "automation_minutes_before_invalid")
		if (event !== "starting" && minutesBefore !== undefined) throw new Error("automation_minutes_before_unexpected")
		return compact({
			kind,
			event,
			minutesBefore,
			query: optionalBounded(value.query, MAX_QUERY, "automation_query_invalid"),
			calendarIds: optionalStringList(value.calendarIds, 200, "automation_calendar_ids_invalid"),
		})
	}
	if (kind === "todo") {
		rejectUnknown(value, ["kind", "event", "minutesBefore", "todoId", "tags"], "automation_trigger_field_invalid")
		const event = oneOf(
			value.event,
			["created", "updated", "completed", "reopened", "due"],
			"automation_todo_event_invalid",
		)
		const minutesBefore = optionalInt(value.minutesBefore, 0, 43_200, "automation_minutes_before_invalid")
		if (event !== "due" && minutesBefore !== undefined) throw new Error("automation_minutes_before_unexpected")
		return compact({
			kind,
			event,
			minutesBefore,
			todoId: optionalInt(value.todoId, 1, Number.MAX_SAFE_INTEGER, "automation_todo_id_invalid"),
			tags: optionalStringList(value.tags, 100, "automation_tags_invalid"),
		})
	}
	if (kind === "notification") {
		rejectUnknown(
			value,
			["kind", "event", "packageNames", "channelIds", "categories", "query"],
			"automation_trigger_field_invalid",
		)
		const packages = optionalStringList(value.packageNames, 255, "automation_notification_packages_invalid")
		if (packages?.some((item) => !ANDROID_PACKAGE.test(item)))
			throw new Error("automation_notification_package_invalid")
		return compact({
			kind,
			event: oneOf(value.event, ["posted", "updated", "removed"], "automation_notification_event_invalid"),
			packageNames: packages,
			channelIds: optionalStringList(value.channelIds, 200, "automation_notification_channels_invalid"),
			categories: optionalStringList(value.categories, 100, "automation_notification_categories_invalid"),
			query: optionalBounded(value.query, MAX_QUERY, "automation_query_invalid"),
		})
	}
	if (kind === "location") {
		rejectUnknown(value, ["kind", "transition", "placeId"], "automation_trigger_field_invalid")
		return {
			kind,
			transition: oneOf(value.transition, ["enter", "exit", "dwell"], "automation_location_transition_invalid"),
			placeId: automationId(value.placeId, "automation_place_id_invalid"),
		}
	}
	if (kind === "activity") {
		rejectUnknown(value, ["kind", "transition", "activities"], "automation_trigger_field_invalid")
		const activities = requiredEnumList(
			value.activities,
			["stationary", "walking", "running", "cycling", "driving"],
			"automation_activities_invalid",
		)
		return {
			kind,
			transition: oneOf(value.transition, ["enter", "exit"], "automation_activity_transition_invalid"),
			activities,
		}
	}
	if (kind === "charging") {
		rejectUnknown(value, ["kind", "state", "batteryPercent"], "automation_trigger_field_invalid")
		return compact({
			kind,
			state: oneOf(value.state, ["connected", "disconnected"], "automation_charging_state_invalid"),
			batteryPercent: optionalInt(value.batteryPercent, 0, 100, "automation_battery_percent_invalid"),
		})
	}
	if (kind === "connectivity") {
		rejectUnknown(value, ["kind", "state", "networkTypes"], "automation_trigger_field_invalid")
		return compact({
			kind,
			state: oneOf(value.state, ["online", "offline"], "automation_connectivity_state_invalid"),
			networkTypes:
				value.networkTypes === undefined
					? undefined
					: requiredEnumList(
							value.networkTypes,
							["wifi", "cellular", "ethernet", "vpn", "other"],
							"automation_network_types_invalid",
						),
		})
	}
	if (kind === "health") {
		rejectUnknown(value, ["kind", "event", "recordTypes"], "automation_trigger_field_invalid")
		const recordTypes = requiredStringList(value.recordTypes, 100, "automation_health_record_types_invalid")
		if (recordTypes.some((record) => !phoneHealthRecordDefinition(record)))
			throw new Error("automation_health_record_type_invalid")
		return {
			kind,
			event: oneOf(value.event, ["created", "updated"], "automation_health_event_invalid"),
			recordTypes,
		}
	}
	if (kind === "clara") {
		rejectUnknown(value, ["kind", "eventTypes"], "automation_trigger_field_invalid")
		const eventTypes = requiredStringList(value.eventTypes, 100, "automation_clara_event_types_invalid")
		if (eventTypes.some((event) => !EVENT_TYPE.test(event))) throw new Error("automation_clara_event_type_invalid")
		return { kind, eventTypes }
	}
	throw new Error("automation_trigger_kind_invalid")
}

function normalizeAction(input: AutomationActionInput, now: number): Record<string, unknown> {
	const value = plainObject(input, "automation_action_invalid")
	const kind = typeof value.kind === "string" ? value.kind : ""
	if (kind === "record") {
		rejectUnknown(value, ["kind"], "automation_action_field_invalid")
		return { kind }
	}
	if (kind === "notify") {
		rejectUnknown(value, ["kind", "title", "body", "destination"], "automation_action_field_invalid")
		return compact({
			kind,
			title: bounded(value.title, 160, "automation_notification_title_invalid"),
			body: bounded(value.body, MAX_TEXT, "automation_notification_body_invalid", true),
			destination: optionalBounded(value.destination, 80, "automation_destination_invalid"),
		})
	}
	if (kind === "todo_create") {
		rejectUnknown(value, ["kind", "title", "description", "tags"], "automation_action_field_invalid")
		return compact({
			kind,
			title: bounded(value.title, 500, "automation_todo_title_invalid"),
			description: optionalBounded(value.description, MAX_TEXT, "automation_todo_description_invalid", true),
			tags: optionalStringList(value.tags, 100, "automation_tags_invalid"),
		})
	}
	if (kind === "ask_clara") {
		rejectUnknown(value, ["kind", "prompt"], "automation_action_field_invalid")
		return { kind, prompt: bounded(value.prompt, MAX_TEXT, "automation_prompt_invalid", true) }
	}
	if (kind === "phone_command") {
		rejectUnknown(value, ["kind", "request"], "automation_action_field_invalid")
		const request = plainObject(
			value.request,
			"automation_phone_command_invalid",
		) as unknown as PhoneDeviceCommandRequest
		const normalized = normalizePhoneDeviceCommandRequest(request, now)
		return { kind, commandKind: normalized.kind, payload: normalized.payload }
	}
	throw new Error("automation_action_kind_invalid")
}

function validateAuthority(authority: AutomationAuthority, action: Record<string, unknown>): void {
	const actionKind = action.kind as AutomationActionKind
	if (authority === "observation" && actionKind !== "record") throw new Error("automation_observation_action_invalid")
	if (authority !== "observation" && actionKind === "record") throw new Error("automation_record_authority_invalid")
	if (authority === "recommendation" && actionKind !== "notify" && actionKind !== "ask_clara") {
		throw new Error("automation_recommendation_action_invalid")
	}
	if (authority === "execution" && actionKind === "phone_command") {
		const commandKind = action.commandKind as PhoneDeviceCommandKind
		if (!AUTO_EXECUTABLE_PHONE_COMMANDS.has(commandKind))
			throw new Error("automation_phone_command_requires_confirmation")
	}
}

function normalizeDateParts(value: unknown): AutomationDateParts {
	const input = plainObject(value, "automation_time_invalid")
	rejectUnknown(
		input,
		["year", "month", "day", "hour", "minute", "second", "timeZone"],
		"automation_time_field_invalid",
	)
	const year = requiredInt(input.year, 1, 9999, "automation_time_year_invalid")
	const month = requiredInt(input.month, 1, 12, "automation_time_month_invalid")
	const day = requiredInt(input.day, 1, 31, "automation_time_day_invalid")
	const probe = new Date(Date.UTC(year, month - 1, day))
	if (probe.getUTCFullYear() !== year || probe.getUTCMonth() !== month - 1 || probe.getUTCDate() !== day) {
		throw new Error("automation_time_day_invalid")
	}
	const hour = optionalInt(input.hour, 0, 23, "automation_time_hour_invalid")
	const minute = optionalInt(input.minute, 0, 59, "automation_time_minute_invalid")
	const second = optionalInt(input.second, 0, 59, "automation_time_second_invalid")
	if ((minute !== undefined || second !== undefined) && hour === undefined)
		throw new Error("automation_time_hour_required")
	if (second !== undefined && minute === undefined) throw new Error("automation_time_minute_required")
	const timeZone = bounded(input.timeZone, 100, "automation_timezone_invalid")
	try {
		new Intl.DateTimeFormat("en", { timeZone }).format(0)
	} catch {
		throw new Error("automation_timezone_invalid")
	}
	const normalized = compact({ year, month, day, hour, minute, second, timeZone }) as AutomationDateParts
	try {
		datePartsToEpochMs(normalized, "automation time")
	} catch (cause) {
		throw new Error("automation_time_invalid", { cause })
	}
	return normalized
}

function initialRunStatus(authority: AutomationAuthority): AutomationRunStatus {
	if (authority === "observation") return "observed"
	if (authority === "recommendation") return "recommended"
	if (authority === "preparation") return "prepared"
	if (authority === "confirmation") return "pending_confirmation"
	return "pending_execution"
}

function initialTerminalTime(authority: AutomationAuthority, now: number): number | null {
	return authority === "observation" ? now : null
}

function automationAuthority(value: unknown): AutomationAuthority {
	if (!AUTOMATION_AUTHORITIES.includes(value as AutomationAuthority)) throw new Error("automation_authority_invalid")
	return value as AutomationAuthority
}

function triggerKind(value: Record<string, unknown>): AutomationTriggerKind {
	const kind = value.kind
	if (
		!new Set([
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
		]).has(kind as string)
	) {
		throw new Error("automation_trigger_kind_invalid")
	}
	return kind as AutomationTriggerKind
}

function automationId(value: unknown, error: string): string {
	const id = typeof value === "string" ? value.trim().toLowerCase() : ""
	if (!UUID.test(id)) throw new Error(error)
	return id
}

function deviceKey(value: unknown, required: boolean): string {
	const key = typeof value === "string" ? value.trim() : ""
	if ((!key && required) || key.length > MAX_DEVICE_KEY || hasInvalidControl(key, false))
		throw new Error("automation_device_invalid")
	return key
}

function revision(value: unknown): number {
	return requiredInt(value, 1, Number.MAX_SAFE_INTEGER, "automation_revision_invalid")
}

function plainObject(value: unknown, error: string): Record<string, unknown> {
	if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(error)
	return value as Record<string, unknown>
}

function rejectUnknown(value: Record<string, unknown>, allowed: string[], error: string): void {
	const keys = new Set(allowed)
	if (Object.keys(value).some((key) => !keys.has(key))) throw new Error(error)
}

function oneOf<T extends string>(value: unknown, allowed: readonly T[], error: string): T {
	if (typeof value !== "string" || !allowed.includes(value as T)) throw new Error(error)
	return value as T
}

function requiredInt(value: unknown, min: number, max: number, error: string): number {
	if (!Number.isSafeInteger(value) || (value as number) < min || (value as number) > max) throw new Error(error)
	return value as number
}

function optionalInt(value: unknown, min: number, max: number, error: string): number | undefined {
	return value === undefined ? undefined : requiredInt(value, min, max, error)
}

function bounded(value: unknown, max: number, error: string, multiline = false): string {
	if (typeof value !== "string") throw new Error(error)
	const result = value.trim()
	if (!result || result.length > max || hasInvalidControl(result, multiline)) throw new Error(error)
	return result
}

function optionalBounded(value: unknown, max: number, error: string, multiline = false): string | undefined {
	return value === undefined || value === null || value === "" ? undefined : bounded(value, max, error, multiline)
}

function hasInvalidControl(value: string, multiline: boolean): boolean {
	for (const character of value) {
		const code = character.charCodeAt(0)
		if (code === 0x7f) return true
		if (code <= 0x1f && (!multiline || (code !== 0x09 && code !== 0x0a && code !== 0x0d))) return true
	}
	return false
}

function requiredStringList(value: unknown, maxLength: number, error: string): string[] {
	if (!Array.isArray(value) || value.length === 0 || value.length > MAX_FILTER_VALUES) throw new Error(error)
	const normalized = value.map((entry) => bounded(entry, maxLength, error))
	if (new Set(normalized.map((entry) => entry.toLocaleLowerCase())).size !== normalized.length) throw new Error(error)
	return normalized
}

function optionalStringList(value: unknown, maxLength: number, error: string): string[] | undefined {
	return value === undefined ? undefined : requiredStringList(value, maxLength, error)
}

function requiredEnumList<T extends string>(value: unknown, allowed: readonly T[], error: string): T[] {
	const items = requiredStringList(value, 100, error)
	if (items.some((item) => !allowed.includes(item as T))) throw new Error(error)
	return items as T[]
}

function compact<T extends Record<string, unknown>>(value: T): T {
	return Object.fromEntries(Object.entries(value).filter(([, item]) => item !== undefined)) as T
}

function resultMatches(current: Record<string, unknown> | null, requested: Record<string, unknown> | null): boolean {
	if (requested === null) return true
	if (current === null) return false
	return Object.entries(requested).every(([key, value]) => JSON.stringify(current[key]) === JSON.stringify(value))
}
