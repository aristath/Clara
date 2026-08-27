import { randomUUID } from "node:crypto"
import type { Database as DatabaseType } from "better-sqlite3"
import { getSessionsHandle } from "$lib/server/core/user-db"

export type PhoneDeviceCommandKind =
	| "message_compose"
	| "call_prepare"
	| "contact_create"
	| "contact_edit"
	| "location_current"
	| "navigation_prepare"
export type PhoneDeviceCommandStatus =
	| "pending_confirmation"
	| "pending_execution"
	| "executed"
	| "denied"
	| "expired"
	| "failed"

export interface PhoneContactLabeledValue {
	value: string
	label?: string
}

export interface PhoneContactRelationship {
	name: string
	label?: string
}

export interface PhoneContactDraft {
	displayName?: string
	phones?: PhoneContactLabeledValue[]
	emails?: PhoneContactLabeledValue[]
	organization?: string
	jobTitle?: string
	notes?: string
	birthday?: string
	relationships?: PhoneContactRelationship[]
}

export type PhoneDeviceCommandRequest =
	| { kind: "message_compose"; recipient?: string; body?: string }
	| { kind: "call_prepare"; phoneNumber: string }
	| { kind: "contact_create"; draft: PhoneContactDraft }
	| { kind: "contact_edit"; contactId: string; draft: PhoneContactDraft }
	| { kind: "location_current"; precision: "approximate" | "precise" }
	| {
			kind: "navigation_prepare"
			query?: string
			latitude?: number
			longitude?: number
			label?: string
			mode: "show" | "navigate"
	  }

export interface PhoneDeviceCommand {
	id: string
	device_pubkey: string
	kind: PhoneDeviceCommandKind
	payload_json: string
	status: PhoneDeviceCommandStatus
	requested_by: string
	confirmation_policy: "always" | "preauthorized"
	completed_by: string | null
	created_at: number
	expires_at: number
	completed_at: number | null
	result_json: string | null
}

const COMMAND_TTL_MS = 60 * 60_000
const MAX_DEVICE_KEY = 1_024
const MAX_PHONE = 128
const MAX_EMAIL = 320
const MAX_CONTACT_NAME = 500
const MAX_CONTACT_LABEL = 100
const MAX_CONTACT_VALUES = 20
const MAX_CONTACT_NOTES = 4_000
const MAX_MESSAGE_BODY = 4_000
const MAX_RESULT_MESSAGE = 1_000
const MAX_REQUESTED_BY = 200
const MAX_NAVIGATION_QUERY = 500
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const PHONE = /^[0-9+*#(). \t-]+$/
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/
const CONTACT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i

function trimmedOptional(value: string | undefined): string | null {
	const trimmed = value?.trim() ?? ""
	return trimmed || null
}

function phone(value: string | undefined, error: string): string {
	const trimmed = trimmedOptional(value)
	if (!trimmed || trimmed.length > MAX_PHONE || !PHONE.test(trimmed) || !/[0-9]/.test(trimmed)) {
		throw new Error(error)
	}
	return trimmed
}

function hasInvalidControl(value: string, multiline: boolean): boolean {
	for (const character of value) {
		const code = character.charCodeAt(0)
		if (code === 0x7f) return true
		if (code <= 0x1f && (!multiline || (code !== 0x09 && code !== 0x0a && code !== 0x0d))) return true
	}
	return false
}

function bounded(value: string | undefined, max: number, error: string, multiline = false): string | null {
	const trimmed = trimmedOptional(value)
	if (!trimmed) return null
	if (trimmed.length > max || hasInvalidControl(trimmed, multiline)) throw new Error(error)
	return trimmed
}

function labeledValues(
	values: PhoneContactLabeledValue[] | undefined,
	kind: "phone" | "email",
): Record<string, string>[] {
	if (values === undefined) return []
	if (!Array.isArray(values) || values.length > MAX_CONTACT_VALUES) throw new Error(`contact_${kind}s_invalid`)
	return values.map((item) => {
		if (!item || typeof item !== "object") throw new Error(`contact_${kind}_invalid`)
		const raw = bounded(item.value, kind === "phone" ? MAX_PHONE : MAX_EMAIL, `contact_${kind}_invalid`)
		if (!raw) throw new Error(`contact_${kind}_invalid`)
		const value = kind === "phone" ? phone(raw, "contact_phone_invalid") : raw
		if (kind === "email" && !EMAIL.test(value)) throw new Error("contact_email_invalid")
		const label = bounded(item.label, MAX_CONTACT_LABEL, `contact_${kind}_label_invalid`)
		return { value, ...(label ? { label } : {}) }
	})
}

function relationships(values: PhoneContactRelationship[] | undefined): Record<string, string>[] {
	if (values === undefined) return []
	if (!Array.isArray(values) || values.length > MAX_CONTACT_VALUES) throw new Error("contact_relationships_invalid")
	return values.map((item) => {
		if (!item || typeof item !== "object") throw new Error("contact_relationship_invalid")
		const name = bounded(item.name, MAX_CONTACT_NAME, "contact_relationship_invalid")
		if (!name) throw new Error("contact_relationship_invalid")
		const label = bounded(item.label, MAX_CONTACT_LABEL, "contact_relationship_label_invalid")
		return { name, ...(label ? { label } : {}) }
	})
}

function birthday(value: string | undefined): string | null {
	const normalized = bounded(value, 10, "contact_birthday_invalid")
	if (!normalized) return null
	const match = /^(?:(\d{4})-(\d{2})-(\d{2})|--(\d{2})-(\d{2}))$/.exec(normalized)
	if (!match) throw new Error("contact_birthday_invalid")
	const year = match[1] ? Number(match[1]) : 2000
	const month = Number(match[2] ?? match[4])
	const day = Number(match[3] ?? match[5])
	const parsed = new Date(Date.UTC(year, month - 1, day))
	if (parsed.getUTCFullYear() !== year || parsed.getUTCMonth() !== month - 1 || parsed.getUTCDate() !== day) {
		throw new Error("contact_birthday_invalid")
	}
	return normalized
}

function contactDraft(draft: PhoneContactDraft): Record<string, unknown> {
	if (!draft || typeof draft !== "object" || Array.isArray(draft)) throw new Error("contact_draft_invalid")
	const displayName = bounded(draft.displayName, MAX_CONTACT_NAME, "contact_display_name_invalid")
	const phones = labeledValues(draft.phones, "phone")
	const emails = labeledValues(draft.emails, "email")
	const organization = bounded(draft.organization, MAX_CONTACT_NAME, "contact_organization_invalid")
	const jobTitle = bounded(draft.jobTitle, MAX_CONTACT_NAME, "contact_job_title_invalid")
	const notes = bounded(draft.notes, MAX_CONTACT_NOTES, "contact_notes_invalid", true)
	const birthdayValue = birthday(draft.birthday)
	const relationshipValues = relationships(draft.relationships)
	const result = {
		...(displayName ? { display_name: displayName } : {}),
		...(phones.length > 0 ? { phones } : {}),
		...(emails.length > 0 ? { emails } : {}),
		...(organization ? { organization } : {}),
		...(jobTitle ? { job_title: jobTitle } : {}),
		...(notes ? { notes } : {}),
		...(birthdayValue ? { birthday: birthdayValue } : {}),
		...(relationshipValues.length > 0 ? { relationships: relationshipValues } : {}),
	}
	if (Object.keys(result).length === 0) throw new Error("contact_content_required")
	return result
}

function normalizedPayload(request: PhoneDeviceCommandRequest): Record<string, unknown> {
	if (request.kind === "message_compose") {
		const recipient = trimmedOptional(request.recipient)
		const body = trimmedOptional(request.body)
		if (!recipient && !body) throw new Error("message_content_required")
		if (recipient) phone(recipient, "message_recipient_invalid")
		if (body && body.length > MAX_MESSAGE_BODY) throw new Error("message_body_too_large")
		return { recipient, body }
	}
	if (request.kind === "call_prepare") {
		return { phone_number: phone(request.phoneNumber, "phone_number_invalid") }
	}
	if (request.kind === "contact_create") return contactDraft(request.draft)
	if (request.kind === "contact_edit") {
		const contactId = request.contactId.trim().toLowerCase()
		if (!CONTACT_ID.test(contactId)) throw new Error("phone_contact_id_invalid")
		return { contact_id: contactId, ...contactDraft(request.draft) }
	}
	if (request.kind === "location_current") {
		if (request.precision !== "approximate" && request.precision !== "precise") {
			throw new Error("location_precision_invalid")
		}
		return { precision: request.precision }
	}
	if (request.kind === "navigation_prepare") {
		if (request.mode !== "show" && request.mode !== "navigate") throw new Error("navigation_mode_invalid")
		const query = bounded(request.query, MAX_NAVIGATION_QUERY, "navigation_query_invalid")
		if (query && (/^[a-z][a-z0-9+.-]*:/i.test(query) || query.includes("://"))) {
			throw new Error("navigation_query_invalid")
		}
		const latitude = request.latitude
		const longitude = request.longitude
		if ((latitude === undefined) !== (longitude === undefined)) throw new Error("navigation_location_invalid")
		if (latitude !== undefined && (!Number.isFinite(latitude) || latitude < -90 || latitude > 90)) {
			throw new Error("navigation_location_invalid")
		}
		if (longitude !== undefined && (!Number.isFinite(longitude) || longitude < -180 || longitude > 180)) {
			throw new Error("navigation_location_invalid")
		}
		if (!query && latitude === undefined) throw new Error("navigation_destination_required")
		const label = bounded(request.label, MAX_CONTACT_NAME, "navigation_label_invalid")
		return {
			mode: request.mode,
			...(query ? { query } : {}),
			...(latitude !== undefined ? { latitude, longitude } : {}),
			...(label ? { label } : {}),
		}
	}
	throw new Error("phone_device_command_kind_invalid")
}

function pendingStatusSql(): string {
	return "('pending_confirmation', 'pending_execution')"
}

function expireCommand(id: string, devicePubkey: string, now: number, db: DatabaseType): boolean {
	return (
		db
			.prepare(
				`UPDATE phone_device_commands SET status = 'expired', completed_at = ?, result_json = NULL
				 WHERE id = ? AND device_pubkey = ? AND status IN ${pendingStatusSql()} AND expires_at <= ?`,
			)
			.run(now, id, devicePubkey, now).changes === 1
	)
}

export function queuePhoneDeviceCommand(
	devicePubkey: string,
	request: PhoneDeviceCommandRequest,
	now = Date.now(),
	db: DatabaseType = getSessionsHandle().db,
	requestedBy = "clara",
): PhoneDeviceCommand {
	const target = devicePubkey.trim()
	if (!target || target.length > MAX_DEVICE_KEY) throw new Error("device_pubkey_invalid")
	const requester = requestedBy.trim() || "clara"
	if (requester.length > MAX_REQUESTED_BY) throw new Error("phone_device_requested_by_invalid")
	const payloadJson = JSON.stringify(normalizedPayload(request))
	const existing = db
		.prepare(
			`SELECT * FROM phone_device_commands
			 WHERE device_pubkey = ? AND kind = ? AND payload_json = ?
			   AND status IN ${pendingStatusSql()} AND expires_at > ?
			 ORDER BY created_at DESC LIMIT 1`,
		)
		.get(target, request.kind, payloadJson, now) as PhoneDeviceCommand | undefined
	if (existing) return existing

	const preauthorized = request.kind === "location_current"
	const command: PhoneDeviceCommand = {
		id: randomUUID(),
		device_pubkey: target,
		kind: request.kind,
		payload_json: payloadJson,
		status: preauthorized ? "pending_execution" : "pending_confirmation",
		requested_by: requester,
		confirmation_policy: preauthorized ? "preauthorized" : "always",
		completed_by: null,
		created_at: now,
		expires_at: now + COMMAND_TTL_MS,
		completed_at: null,
		result_json: null,
	}
	db.prepare(
		`INSERT INTO phone_device_commands
		 (id, device_pubkey, kind, payload_json, status, requested_by, confirmation_policy, completed_by,
		  created_at, expires_at, completed_at, result_json)
		 VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, NULL, NULL)`,
	).run(
		command.id,
		command.device_pubkey,
		command.kind,
		command.payload_json,
		command.status,
		command.requested_by,
		command.confirmation_policy,
		command.created_at,
		command.expires_at,
	)
	return command
}

export function pendingPhoneDeviceCommands(
	devicePubkey: string,
	now = Date.now(),
	db: DatabaseType = getSessionsHandle().db,
): Record<string, unknown>[] {
	db.prepare(
		`UPDATE phone_device_commands SET status = 'expired', completed_at = ?, result_json = NULL
		 WHERE device_pubkey = ? AND status IN ${pendingStatusSql()} AND expires_at <= ?`,
	).run(now, devicePubkey, now)
	const rows = db
		.prepare(
			`SELECT * FROM phone_device_commands
			 WHERE device_pubkey = ? AND status IN ${pendingStatusSql()} AND expires_at > ?
			 ORDER BY created_at, id`,
		)
		.all(devicePubkey, now) as PhoneDeviceCommand[]
	return rows.map((command) => ({
		id: command.id,
		kind: command.kind,
		...(JSON.parse(command.payload_json) as Record<string, unknown>),
		requested_by: command.requested_by,
		confirmation_policy: command.confirmation_policy,
		created_at: command.created_at,
		expires_at: command.expires_at,
	}))
}

export function completePhoneDeviceCommand(
	payload: Record<string, unknown>,
	devicePubkey: string,
	now = Date.now(),
	db: DatabaseType = getSessionsHandle().db,
): boolean {
	if (typeof payload.id !== "string" || !UUID.test(payload.id)) throw new Error("phone_device_command_id_invalid")
	const status = payload.status
	if (status !== "executed" && status !== "denied" && status !== "expired" && status !== "failed") {
		throw new Error("phone_device_command_status_invalid")
	}
	if (expireCommand(payload.id, devicePubkey, now, db)) return true
	const command = db
		.prepare(`SELECT kind FROM phone_device_commands WHERE id = ? AND device_pubkey = ?`)
		.get(payload.id, devicePubkey) as Pick<PhoneDeviceCommand, "kind"> | undefined
	const observationId = typeof payload.observation_id === "string" ? payload.observation_id.toLowerCase() : ""
	if (status === "executed" && command?.kind === "location_current") {
		if (!UUID.test(observationId)) return false
		const observation = db
			.prepare(
				`SELECT 1 FROM phone_context_observations
				 WHERE device_pubkey = ? AND id = ? AND kind = 'location'`,
			)
			.get(devicePubkey, observationId)
		if (!observation) return false
	}
	const message = typeof payload.message === "string" ? payload.message.trim().slice(0, MAX_RESULT_MESSAGE) : ""
	const resultJson = JSON.stringify({
		message: status === "expired" ? null : message || null,
		...(observationId ? { observation_id: observationId } : {}),
	})
	return (
		db
			.prepare(
				`UPDATE phone_device_commands
				 SET status = ?, completed_at = ?, completed_by = 'android_device', result_json = ?
				 WHERE id = ? AND device_pubkey = ? AND status IN ${pendingStatusSql()} AND expires_at > ?`,
			)
			.run(status, now, resultJson, payload.id, devicePubkey, now).changes === 1
	)
}

export function phoneDeviceCommandStatus(
	id: string,
	db: DatabaseType = getSessionsHandle().db,
	now = Date.now(),
): Record<string, unknown> | null {
	if (!UUID.test(id)) return null
	db.prepare(
		`UPDATE phone_device_commands SET status = 'expired', completed_at = ?, result_json = NULL
		 WHERE id = ? AND status IN ${pendingStatusSql()} AND expires_at <= ?`,
	).run(now, id, now)
	const row = db.prepare(`SELECT * FROM phone_device_commands WHERE id = ?`).get(id) as PhoneDeviceCommand | undefined
	if (!row) return null
	const payload = JSON.parse(row.payload_json) as Record<string, unknown>
	const result = row.result_json ? (JSON.parse(row.result_json) as Record<string, unknown>) : {}
	return {
		id: row.id,
		kind: row.kind,
		status: row.status,
		requested_by: row.requested_by,
		confirmation_policy: row.confirmation_policy,
		completed_by: row.completed_by,
		...payload,
		created_at: row.created_at,
		expires_at: row.expires_at,
		completed_at: row.completed_at,
		message: typeof result.message === "string" ? result.message : null,
		observation_id: typeof result.observation_id === "string" ? result.observation_id : null,
	}
}
