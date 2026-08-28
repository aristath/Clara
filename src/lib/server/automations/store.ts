import type { Database as DatabaseType } from "better-sqlite3"
import { randomUUID } from "node:crypto"
import { getSessionsHandle } from "$lib/server/core/user-db"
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

interface AutomationRuleRow {
	id: string
	name: string
	enabled: number
	device_pubkey: string | null
	trigger_json: string
	action_json: string
	authority: AutomationAuthority
	cooldown_ms: number
	retention_days: number
	created_by: string
	created_at: number
	updated_at: number
	revision: number
	archived_at: number | null
	last_fired_at: number | null
}

interface AutomationRunRow {
	id: string
	rule_id: string
	rule_name: string | null
	rule_revision: number | null
	device_pubkey: string | null
	trigger_event_id: string
	trigger_kind: AutomationTriggerKind
	trigger_payload_json: string
	action_json: string
	authority: AutomationAuthority
	status: AutomationRunStatus
	created_at: number
	completed_at: number | null
	result_json: string | null
	error: string | null
}

export interface AutomationStore {
	db: DatabaseType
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
	listRuns(ruleId: string, limit?: number): AutomationRun[]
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
	"alarm_set",
	"timer_start",
	"flashlight_set",
	"volume_adjust",
	"media_control",
])

export function createAutomationStore(db: DatabaseType): AutomationStore {
	ensureAutomationSchema(db)

	const getRuleRow = db.prepare(`SELECT * FROM automation_rules WHERE id = ?`)
	const getRunRow = db.prepare(`SELECT * FROM automation_runs WHERE id = ?`)

	return {
		db,
		createRule(input, now = Date.now()) {
			const id = automationId(input.id ?? randomUUID(), "automation_id_invalid")
			const normalized = normalizedRule(input, now)
			db.prepare(
				`INSERT INTO automation_rules
				 (id, name, enabled, device_pubkey, trigger_json, action_json, authority, cooldown_ms,
				  retention_days, created_by, created_at, updated_at, revision, archived_at, last_fired_at)
				 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, NULL, NULL)`,
			).run(
				id,
				normalized.name,
				normalized.enabled ? 1 : 0,
				normalized.devicePubkey,
				JSON.stringify(normalized.trigger),
				JSON.stringify(normalized.action),
				normalized.authority,
				normalized.cooldownMs,
				normalized.retentionDays,
				normalized.createdBy,
				now,
				now,
			)
			return mapRule(getRuleRow.get(id) as AutomationRuleRow)
		},
		updateRule(id, patch, expectedRevision, now = Date.now()) {
			const current = requiredRule(
				getRuleRow.get(automationId(id, "automation_id_invalid")) as AutomationRuleRow | undefined,
			)
			if (current.archivedAt !== null) throw new Error("automation_archived")
			if (current.revision !== revision(expectedRevision)) throw new Error("automation_revision_conflict")
			const normalized = normalizedRulePatch(current, patch, now)
			const changed = db
				.prepare(
					`UPDATE automation_rules SET
					 name = ?, enabled = ?, device_pubkey = ?, trigger_json = ?, action_json = ?, authority = ?,
					 cooldown_ms = ?, retention_days = ?, updated_at = ?, revision = revision + 1
					 WHERE id = ? AND revision = ? AND archived_at IS NULL`,
				)
				.run(
					normalized.name,
					normalized.enabled ? 1 : 0,
					normalized.devicePubkey,
					JSON.stringify(normalized.trigger),
					JSON.stringify(normalized.action),
					normalized.authority,
					normalized.cooldownMs,
					normalized.retentionDays,
					now,
					current.id,
					current.revision,
				)
			if (changed.changes !== 1) throw new Error("automation_revision_conflict")
			return mapRule(getRuleRow.get(current.id) as AutomationRuleRow)
		},
		archiveRule(id, expectedRevision, now = Date.now()) {
			return changeArchiveState(db, getRuleRow, id, expectedRevision, now, true)
		},
		restoreRule(id, expectedRevision, now = Date.now()) {
			return changeArchiveState(db, getRuleRow, id, expectedRevision, now, false)
		},
		getRule(id) {
			const row = getRuleRow.get(automationId(id, "automation_id_invalid")) as AutomationRuleRow | undefined
			return row ? mapRule(row) : null
		},
		listRules(options = {}) {
			const clauses: string[] = []
			const params: unknown[] = []
			if (options.archived !== "all")
				clauses.push(options.archived === true ? "archived_at IS NOT NULL" : "archived_at IS NULL")
			if (options.devicePubkey !== undefined) {
				clauses.push("device_pubkey = ?")
				params.push(deviceKey(options.devicePubkey, true))
			}
			const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : ""
			return (
				db
					.prepare(`SELECT * FROM automation_rules ${where} ORDER BY updated_at DESC, id`)
					.all(...params) as AutomationRuleRow[]
			).map(mapRule)
		},
		beginRun(ruleId, triggerEventId, triggerPayload, now = Date.now()) {
			const rule = this.getRule(ruleId)
			if (!rule) throw new Error("automation_not_found")
			if (!rule.enabled || rule.archivedAt !== null) return null
			const eventId = bounded(triggerEventId, 200, "automation_trigger_event_id_invalid")
			const payload = plainObject(triggerPayload, "automation_trigger_payload_invalid")
			if (Buffer.byteLength(JSON.stringify(payload), "utf8") > MAX_TRIGGER_PAYLOAD_BYTES) {
				throw new Error("automation_trigger_payload_too_large")
			}
			const existing = db
				.prepare(`SELECT * FROM automation_runs WHERE rule_id = ? AND trigger_event_id = ?`)
				.get(rule.id, eventId) as AutomationRunRow | undefined
			if (existing) return { run: mapRun(existing), duplicate: true }

			const inCooldown = rule.lastFiredAt !== null && now - rule.lastFiredAt < rule.cooldownMs
			const run: AutomationRunRow = {
				id: randomUUID(),
				rule_id: rule.id,
				rule_name: rule.name,
				rule_revision: rule.revision,
				device_pubkey: rule.devicePubkey,
				trigger_event_id: eventId,
				trigger_kind: triggerKind(rule.trigger),
				trigger_payload_json: JSON.stringify(payload),
				action_json: JSON.stringify(rule.action),
				authority: rule.authority,
				status: inCooldown ? "skipped" : initialRunStatus(rule.authority),
				created_at: now,
				completed_at: inCooldown ? now : initialTerminalTime(rule.authority, now),
				result_json: null,
				error: inCooldown ? "cooldown" : null,
			}
			db.transaction(() => {
				db.prepare(
					`INSERT INTO automation_runs
					 (id, rule_id, rule_name, rule_revision, device_pubkey, trigger_event_id, trigger_kind,
					  trigger_payload_json, action_json, authority, status, created_at, completed_at, result_json, error)
					 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?)`,
				).run(
					run.id,
					run.rule_id,
					run.rule_name,
					run.rule_revision,
					run.device_pubkey,
					run.trigger_event_id,
					run.trigger_kind,
					run.trigger_payload_json,
					run.action_json,
					run.authority,
					run.status,
					run.created_at,
					run.completed_at,
					run.error,
				)
				if (!inCooldown)
					db.prepare(`UPDATE automation_rules SET last_fired_at = ? WHERE id = ?`).run(now, rule.id)
			})()
			return { run: mapRun(run), duplicate: false }
		},
		completeRun(runId, status, result = null, error = null, now = Date.now()) {
			const id = automationId(runId, "automation_run_id_invalid")
			if (!TERMINAL_STATUSES.has(status)) throw new Error("automation_run_status_invalid")
			const normalizedResult = result === null ? null : plainObject(result, "automation_run_result_invalid")
			const normalizedError = error === null ? null : bounded(error, 1_000, "automation_run_error_invalid")
			const current = getRunRow.get(id) as AutomationRunRow | undefined
			if (!current) throw new Error("automation_run_not_found")
			if (current.completed_at !== null) {
				const currentResult = current.result_json
					? (JSON.parse(current.result_json) as Record<string, unknown>)
					: null
				if (
					current.status === status &&
					resultMatches(currentResult, normalizedResult) &&
					current.error === normalizedError
				)
					return mapRun(current)
				throw new Error("automation_run_already_completed")
			}
			const existingResult = current.result_json
				? (JSON.parse(current.result_json) as Record<string, unknown>)
				: null
			const completedResult =
				normalizedResult === null
					? existingResult
					: existingResult === null
						? normalizedResult
						: { ...existingResult, ...normalizedResult }
			db.prepare(
				`UPDATE automation_runs SET status = ?, completed_at = ?, result_json = ?, error = ? WHERE id = ?`,
			).run(status, now, completedResult === null ? null : JSON.stringify(completedResult), normalizedError, id)
			return mapRun(getRunRow.get(id) as AutomationRunRow)
		},
		annotateRun(runId, result) {
			const id = automationId(runId, "automation_run_id_invalid")
			const normalizedResult = plainObject(result, "automation_run_result_invalid")
			const current = getRunRow.get(id) as AutomationRunRow | undefined
			if (!current) throw new Error("automation_run_not_found")
			if (current.completed_at !== null) {
				throw new Error("automation_run_already_completed")
			}
			db.prepare(`UPDATE automation_runs SET result_json = ? WHERE id = ?`).run(
				JSON.stringify(normalizedResult),
				id,
			)
			return mapRun(getRunRow.get(id) as AutomationRunRow)
		},
		approveRun(runId, approvedBy, now = Date.now()) {
			const id = automationId(runId, "automation_run_id_invalid")
			if (!Number.isSafeInteger(now) || now < 0) throw new Error("automation_timestamp_invalid")
			const actor = bounded(approvedBy, MAX_CREATED_BY, "automation_approved_by_invalid")
			const current = getRunRow.get(id) as AutomationRunRow | undefined
			if (!current) throw new Error("automation_run_not_found")
			if (current.status !== "prepared" && current.status !== "pending_confirmation") {
				throw new Error("automation_run_not_approvable")
			}
			const result = current.result_json ? (JSON.parse(current.result_json) as Record<string, unknown>) : {}
			db.prepare(`UPDATE automation_runs SET status = 'pending_execution', result_json = ? WHERE id = ?`).run(
				JSON.stringify({ ...result, approval: { by: actor, at: now } }),
				id,
			)
			return mapRun(getRunRow.get(id) as AutomationRunRow)
		},
		getRun(id) {
			const row = getRunRow.get(automationId(id, "automation_run_id_invalid")) as AutomationRunRow | undefined
			return row ? mapRun(row) : null
		},
		listRuns(ruleId, limit = 100) {
			if (!Number.isSafeInteger(limit) || limit < 1 || limit > 500)
				throw new Error("automation_run_limit_invalid")
			return (
				db
					.prepare(
						`SELECT * FROM automation_runs WHERE rule_id = ? ORDER BY created_at DESC, id DESC LIMIT ?`,
					)
					.all(automationId(ruleId, "automation_id_invalid"), limit) as AutomationRunRow[]
			).map(mapRun)
		},
		listOpenRuns(options = {}) {
			const limit = options.limit ?? 100
			if (!Number.isSafeInteger(limit) || limit < 1 || limit > 500)
				throw new Error("automation_run_limit_invalid")
			const params: unknown[] = []
			let deviceClause = ""
			if (options.devicePubkey !== undefined) {
				deviceClause = "AND (device_pubkey IS NULL OR device_pubkey = ?)"
				params.push(deviceKey(options.devicePubkey, true))
			}
			params.push(limit)
			return (
				db
					.prepare(
						`SELECT * FROM automation_runs
						 WHERE completed_at IS NULL
						   AND status IN ('prepared', 'pending_confirmation', 'pending_execution')
						   ${deviceClause}
						 ORDER BY created_at DESC, id DESC LIMIT ?`,
					)
					.all(...params) as AutomationRunRow[]
			).map(mapRun)
		},
		pruneRuns(now = Date.now()) {
			return db
				.prepare(
					`DELETE FROM automation_runs
					 WHERE completed_at IS NOT NULL
					   AND completed_at < ? - COALESCE(
					     (SELECT retention_days * 86400000 FROM automation_rules WHERE automation_rules.id = automation_runs.rule_id),
					     2592000000
					   )`,
				)
				.run(now).changes
		},
	}
}

let automationStore: AutomationStore | null = null

export function getAutomationStore(): AutomationStore {
	automationStore ??= createAutomationStore(getSessionsHandle().db)
	return automationStore
}

export function __setAutomationStoreForTests(store: AutomationStore | null): void {
	automationStore = store
}

export function ensureAutomationSchema(db: DatabaseType): void {
	db.exec(`
		CREATE TABLE IF NOT EXISTS automation_rules (
		  id TEXT PRIMARY KEY,
		  name TEXT NOT NULL,
		  enabled INTEGER NOT NULL CHECK(enabled IN (0, 1)),
		  device_pubkey TEXT,
		  trigger_json TEXT NOT NULL CHECK(json_valid(trigger_json)),
		  action_json TEXT NOT NULL CHECK(json_valid(action_json)),
		  authority TEXT NOT NULL CHECK(authority IN ('observation', 'recommendation', 'preparation', 'confirmation', 'execution')),
		  cooldown_ms INTEGER NOT NULL CHECK(cooldown_ms BETWEEN 0 AND 2592000000),
		  retention_days INTEGER NOT NULL CHECK(retention_days BETWEEN 1 AND 3650),
		  created_by TEXT NOT NULL,
		  created_at INTEGER NOT NULL,
		  updated_at INTEGER NOT NULL,
		  revision INTEGER NOT NULL CHECK(revision >= 1),
		  archived_at INTEGER,
		  last_fired_at INTEGER
		);
		CREATE INDEX IF NOT EXISTS idx_automation_rules_active ON automation_rules(archived_at, enabled, updated_at DESC);
		CREATE INDEX IF NOT EXISTS idx_automation_rules_device ON automation_rules(device_pubkey, archived_at, enabled);
		CREATE TABLE IF NOT EXISTS automation_runs (
		  id TEXT PRIMARY KEY,
		  rule_id TEXT NOT NULL REFERENCES automation_rules(id) ON DELETE RESTRICT,
		  rule_name TEXT NOT NULL,
		  rule_revision INTEGER NOT NULL CHECK(rule_revision >= 1),
		  device_pubkey TEXT,
		  trigger_event_id TEXT NOT NULL,
		  trigger_kind TEXT NOT NULL CHECK(trigger_kind IN ('time', 'calendar', 'todo', 'notification', 'location', 'activity', 'charging', 'connectivity', 'health', 'clara')),
		  trigger_payload_json TEXT NOT NULL CHECK(json_valid(trigger_payload_json)),
		  action_json TEXT NOT NULL CHECK(json_valid(action_json)),
		  authority TEXT NOT NULL CHECK(authority IN ('observation', 'recommendation', 'preparation', 'confirmation', 'execution')),
		  status TEXT NOT NULL CHECK(status IN ('observed', 'recommended', 'prepared', 'pending_confirmation', 'pending_execution', 'executed', 'denied', 'skipped', 'failed', 'cancelled')),
		  created_at INTEGER NOT NULL,
		  completed_at INTEGER,
		  result_json TEXT CHECK(result_json IS NULL OR json_valid(result_json)),
		  error TEXT,
		  UNIQUE(rule_id, trigger_event_id)
		);
		CREATE INDEX IF NOT EXISTS idx_automation_runs_rule_time ON automation_runs(rule_id, created_at DESC);
		CREATE INDEX IF NOT EXISTS idx_automation_runs_pending ON automation_runs(status, created_at);
	`)
	const runColumns = db.prepare(`PRAGMA table_info(automation_runs)`).all() as { name: string }[]
	if (!runColumns.some((column) => column.name === "rule_name")) {
		db.exec(`ALTER TABLE automation_runs ADD COLUMN rule_name TEXT`)
	}
	if (!runColumns.some((column) => column.name === "rule_revision")) {
		db.exec(`ALTER TABLE automation_runs ADD COLUMN rule_revision INTEGER`)
	}
	db.exec(`
		UPDATE automation_runs
		SET rule_name = COALESCE(rule_name, (SELECT name FROM automation_rules WHERE id = automation_runs.rule_id), 'Automation'),
		    rule_revision = COALESCE(rule_revision, (SELECT revision FROM automation_rules WHERE id = automation_runs.rule_id), 1)
		WHERE rule_name IS NULL OR rule_revision IS NULL
	`)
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

function changeArchiveState(
	db: DatabaseType,
	getRuleRow: ReturnType<DatabaseType["prepare"]>,
	id: string,
	expectedRevision: number,
	now: number,
	archive: boolean,
): AutomationRule {
	const normalizedId = automationId(id, "automation_id_invalid")
	const current = requiredRule(getRuleRow.get(normalizedId) as AutomationRuleRow | undefined)
	if (current.revision !== revision(expectedRevision)) throw new Error("automation_revision_conflict")
	if ((current.archivedAt !== null) === archive) return current
	const changed = db
		.prepare(
			`UPDATE automation_rules SET archived_at = ?, updated_at = ?, revision = revision + 1
			 WHERE id = ? AND revision = ?`,
		)
		.run(archive ? now : null, now, normalizedId, current.revision)
	if (changed.changes !== 1) throw new Error("automation_revision_conflict")
	return mapRule(getRuleRow.get(normalizedId) as AutomationRuleRow)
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

function mapRule(row: AutomationRuleRow): AutomationRule {
	return {
		id: row.id,
		name: row.name,
		enabled: row.enabled === 1,
		devicePubkey: row.device_pubkey,
		trigger: JSON.parse(row.trigger_json) as Record<string, unknown>,
		action: JSON.parse(row.action_json) as Record<string, unknown>,
		authority: row.authority,
		cooldownMs: row.cooldown_ms,
		retentionDays: row.retention_days,
		createdBy: row.created_by,
		createdAt: row.created_at,
		updatedAt: row.updated_at,
		revision: row.revision,
		archivedAt: row.archived_at,
		lastFiredAt: row.last_fired_at,
	}
}

function mapRun(row: AutomationRunRow): AutomationRun {
	return {
		id: row.id,
		ruleId: row.rule_id,
		ruleName: row.rule_name ?? "Automation",
		ruleRevision: row.rule_revision ?? 1,
		devicePubkey: row.device_pubkey,
		triggerEventId: row.trigger_event_id,
		triggerKind: row.trigger_kind,
		triggerPayload: JSON.parse(row.trigger_payload_json) as Record<string, unknown>,
		action: JSON.parse(row.action_json) as Record<string, unknown>,
		authority: row.authority,
		status: row.status,
		createdAt: row.created_at,
		completedAt: row.completed_at,
		result: row.result_json ? (JSON.parse(row.result_json) as Record<string, unknown>) : null,
		error: row.error,
	}
}

function requiredRule(row: AutomationRuleRow | undefined): AutomationRule {
	if (!row) throw new Error("automation_not_found")
	return mapRule(row)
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
