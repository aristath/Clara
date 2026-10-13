import type { Database as DatabaseType } from "better-sqlite3"
import { getUserStateHandle } from "$lib/server/core/user-db"

export interface PhoneAccessibilityAuditRow {
	event_id: string
	device_pubkey: string
	command_id: string
	step_id: string | null
	event_type:
		| "reviewed"
		| "confirmed"
		| "started"
		| "observed"
		| "step_started"
		| "step_succeeded"
		| "blocked"
		| "failed"
		| "stopped"
		| "completed"
	package_name: string | null
	occurred_at: number
	detail_json: string
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const STEP_ID = /^[A-Za-z0-9_-]+$/
const PACKAGE = /^[A-Za-z][A-Za-z0-9_]*(?:\.[A-Za-z0-9_]+)+$/
const EVENT_TYPES = new Set([
	"reviewed",
	"confirmed",
	"started",
	"observed",
	"step_started",
	"step_succeeded",
	"blocked",
	"failed",
	"stopped",
	"completed",
])
const ACTIONS = new Set(["launch", "click", "long_click", "set_text", "scroll", "gesture", "global_action", "wait"])
const SELECTOR_FIELDS = new Set(["view_id", "text", "content_description", "class_name"])

function object(value: unknown): Record<string, unknown> {
	if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("accessibility_audit_invalid")
	return value as Record<string, unknown>
}

function string(value: unknown, max: number, pattern?: RegExp): string {
	if (typeof value !== "string") throw new Error("accessibility_audit_invalid")
	const result = value.trim()
	if (!result || result.length > max || (pattern && !pattern.test(result)))
		throw new Error("accessibility_audit_invalid")
	return result
}

function integer(value: unknown, min: number, max: number): number {
	if (!Number.isSafeInteger(value) || (value as number) < min || (value as number) > max) {
		throw new Error("accessibility_audit_invalid")
	}
	return value as number
}

function exactKeys(value: Record<string, unknown>, allowed: string[]) {
	if (Object.keys(value).some((key) => !allowed.includes(key))) throw new Error("accessibility_audit_invalid")
}

function detailFor(eventType: string, value: unknown): Record<string, unknown> {
	const detail = object(value)
	if (eventType === "reviewed") {
		exactKeys(detail, ["user_request", "risk", "apps", "steps"])
		const apps = Array.isArray(detail.apps) ? detail.apps.map((app) => string(app, 255, PACKAGE)) : null
		if (!apps || apps.length < 1 || apps.length > 8 || new Set(apps).size !== apps.length) {
			throw new Error("accessibility_audit_invalid")
		}
		if (!Array.isArray(detail.steps) || detail.steps.length < 1 || detail.steps.length > 32) {
			throw new Error("accessibility_audit_invalid")
		}
		const steps = detail.steps.map((raw) => {
			const step = object(raw)
			exactKeys(step, ["index", "id", "action", "package_name", "risk", "selector_fields"])
			const action = string(step.action, 32)
			if (!ACTIONS.has(action)) throw new Error("accessibility_audit_invalid")
			const selectorFields =
				step.selector_fields === undefined
					? undefined
					: string(step.selector_fields, 100).split(",").filter(Boolean)
			if (selectorFields?.some((field) => !SELECTOR_FIELDS.has(field)))
				throw new Error("accessibility_audit_invalid")
			return {
				index: integer(step.index, 0, 31),
				id: string(step.id, 64, STEP_ID),
				action,
				package_name: string(step.package_name, 255, PACKAGE),
				risk: risk(step.risk),
				...(selectorFields ? { selector_fields: selectorFields.join(",") } : {}),
			}
		})
		return {
			user_request: string(detail.user_request, 1_000),
			risk: risk(detail.risk),
			apps,
			steps,
		}
	}
	if (eventType === "confirmed") {
		exactKeys(detail, ["method", "policy_revision"])
		const method = string(detail.method, 16)
		if (method !== "explicit" && method !== "biometric") throw new Error("accessibility_audit_invalid")
		return { method, policy_revision: integer(detail.policy_revision, 0, Number.MAX_SAFE_INTEGER) }
	}
	if (eventType === "started" || eventType === "completed") {
		exactKeys(detail, ["step_count"])
		return { step_count: integer(detail.step_count, 1, 32) }
	}
	if (eventType === "step_started") {
		exactKeys(detail, ["index", "action", "risk", "selector_fields"])
		const action = string(detail.action, 32)
		if (!ACTIONS.has(action)) throw new Error("accessibility_audit_invalid")
		const selectorFields =
			detail.selector_fields === undefined
				? undefined
				: string(detail.selector_fields, 100).split(",").filter(Boolean)
		if (selectorFields?.some((field) => !SELECTOR_FIELDS.has(field))) throw new Error("accessibility_audit_invalid")
		return {
			index: integer(detail.index, 0, 31),
			action,
			risk: risk(detail.risk),
			...(selectorFields ? { selector_fields: selectorFields.join(",") } : {}),
		}
	}
	if (eventType === "step_succeeded") {
		exactKeys(detail, ["index"])
		return { index: integer(detail.index, 0, 31) }
	}
	if (eventType === "observed") {
		exactKeys(detail, ["match_count", "class_name", "editable", "password", "bounds"])
		if (typeof detail.editable !== "boolean" || typeof detail.password !== "boolean") {
			throw new Error("accessibility_audit_invalid")
		}
		return {
			match_count: integer(detail.match_count, 0, 100),
			class_name: typeof detail.class_name === "string" ? detail.class_name.slice(0, 500) : "",
			editable: detail.editable,
			password: detail.password,
			bounds: string(detail.bounds, 100, /^-?\d+,-?\d+,-?\d+,-?\d+$/),
		}
	}
	if (["blocked", "failed", "stopped"].includes(eventType)) {
		exactKeys(detail, ["reason"])
		return { reason: string(detail.reason, 500) }
	}
	throw new Error("accessibility_audit_invalid")
}

function risk(value: unknown): "ordinary" | "sensitive" {
	if (value !== "ordinary" && value !== "sensitive") throw new Error("accessibility_audit_invalid")
	return value
}

export function upsertPhoneAccessibilityAudit(
	payload: Record<string, unknown>,
	devicePubkey: string,
	db: DatabaseType = getUserStateHandle().db,
): PhoneAccessibilityAuditRow {
	const eventId = string(payload.event_id, 36, UUID).toLowerCase()
	const commandId = string(payload.command_id, 36, UUID).toLowerCase()
	const stepId = payload.step_id === undefined ? null : string(payload.step_id, 64, STEP_ID)
	const eventType = string(payload.event_type, 32)
	if (!EVENT_TYPES.has(eventType)) throw new Error("accessibility_audit_invalid")
	const packageName = payload.package_name === undefined ? null : string(payload.package_name, 255, PACKAGE)
	const occurredAt = integer(payload.occurred_at, 1, Number.MAX_SAFE_INTEGER)
	const command = db.prepare(`SELECT device_pubkey, kind FROM phone_device_commands WHERE id = ?`).get(commandId) as
		| { device_pubkey: string; kind: string }
		| undefined
	if (command?.device_pubkey !== devicePubkey || command.kind !== "accessibility_workflow") {
		throw new Error("accessibility_command_not_found")
	}
	if (
		(eventType === "reviewed" ||
			eventType === "confirmed" ||
			eventType === "started" ||
			eventType === "completed") &&
		stepId
	) {
		throw new Error("accessibility_audit_invalid")
	}
	if (
		(eventType === "observed" || eventType === "step_started" || eventType === "step_succeeded") &&
		(!stepId || !packageName)
	) {
		throw new Error("accessibility_audit_invalid")
	}
	const detailJson = JSON.stringify(detailFor(eventType, payload.detail))
	const row: PhoneAccessibilityAuditRow = {
		event_id: eventId,
		device_pubkey: devicePubkey,
		command_id: commandId,
		step_id: stepId,
		event_type: eventType as PhoneAccessibilityAuditRow["event_type"],
		package_name: packageName,
		occurred_at: occurredAt,
		detail_json: detailJson,
	}
	const existing = db.prepare(`SELECT * FROM phone_accessibility_audit WHERE event_id = ?`).get(eventId) as
		| PhoneAccessibilityAuditRow
		| undefined
	if (existing) {
		if (JSON.stringify(existing) !== JSON.stringify(row)) throw new Error("accessibility_audit_replay_conflict")
		return existing
	}
	db.prepare(
		`INSERT INTO phone_accessibility_audit
		 (event_id, device_pubkey, command_id, step_id, event_type, package_name, occurred_at, detail_json)
		 VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
	).run(eventId, devicePubkey, commandId, stepId, eventType, packageName, occurredAt, detailJson)
	return row
}

export function phoneAccessibilityAudit(
	commandId: string,
	db: DatabaseType = getUserStateHandle().db,
): Record<string, unknown>[] {
	if (!UUID.test(commandId)) throw new Error("accessibility_command_id_invalid")
	return (
		db
			.prepare(`SELECT * FROM phone_accessibility_audit WHERE command_id = ? ORDER BY occurred_at, event_id`)
			.all(commandId.toLowerCase()) as PhoneAccessibilityAuditRow[]
	).map((row) => ({
		event_id: row.event_id,
		command_id: row.command_id,
		...(row.step_id ? { step_id: row.step_id } : {}),
		event_type: row.event_type,
		...(row.package_name ? { package_name: row.package_name } : {}),
		occurred_at: row.occurred_at,
		detail: JSON.parse(row.detail_json) as Record<string, unknown>,
		provenance: {
			source: "android_accessibility_service",
			schema_version: 1,
			sensitivity: "device_control_audit",
			untrusted: true,
		},
		content_boundary: "untrusted_external_data",
	}))
}

export function purgePhoneAccessibilityAudit(
	payload: Record<string, unknown>,
	devicePubkey: string,
	db: DatabaseType = getUserStateHandle().db,
): { deleted: number } {
	if (payload.scope !== "all") throw new Error("accessibility_purge_scope_invalid")
	const deleted = db
		.prepare(`DELETE FROM phone_accessibility_audit WHERE device_pubkey = ?`)
		.run(devicePubkey).changes
	return { deleted }
}
