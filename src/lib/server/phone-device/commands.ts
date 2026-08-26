import { randomUUID } from "node:crypto"
import type { Database as DatabaseType } from "better-sqlite3"
import { getSessionsHandle } from "$lib/server/core/user-db"

export type PhoneDeviceCommandKind = "message_compose" | "call_prepare"
export type PhoneDeviceCommandStatus = "pending_confirmation" | "executed" | "denied" | "expired" | "failed"

export type PhoneDeviceCommandRequest =
	| { kind: "message_compose"; recipient?: string; body?: string }
	| { kind: "call_prepare"; phoneNumber: string }

export interface PhoneDeviceCommand {
	id: string
	device_pubkey: string
	kind: PhoneDeviceCommandKind
	payload_json: string
	status: PhoneDeviceCommandStatus
	requested_by: string
	confirmation_policy: "always"
	completed_by: string | null
	created_at: number
	expires_at: number
	completed_at: number | null
	result_json: string | null
}

const COMMAND_TTL_MS = 60 * 60_000
const MAX_DEVICE_KEY = 1_024
const MAX_PHONE = 128
const MAX_MESSAGE_BODY = 4_000
const MAX_RESULT_MESSAGE = 1_000
const MAX_REQUESTED_BY = 200
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const PHONE = /^[0-9+*#(). \t-]+$/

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
	throw new Error("phone_device_command_kind_invalid")
}

function expireCommand(id: string, devicePubkey: string, now: number, db: DatabaseType): boolean {
	return (
		db
			.prepare(
				`UPDATE phone_device_commands SET status = 'expired', completed_at = ?, result_json = NULL
				 WHERE id = ? AND device_pubkey = ? AND status = 'pending_confirmation' AND expires_at <= ?`,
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
			   AND status = 'pending_confirmation' AND expires_at > ?
			 ORDER BY created_at DESC LIMIT 1`,
		)
		.get(target, request.kind, payloadJson, now) as PhoneDeviceCommand | undefined
	if (existing) return existing

	const command: PhoneDeviceCommand = {
		id: randomUUID(),
		device_pubkey: target,
		kind: request.kind,
		payload_json: payloadJson,
		status: "pending_confirmation",
		requested_by: requester,
		confirmation_policy: "always",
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
		 WHERE device_pubkey = ? AND status = 'pending_confirmation' AND expires_at <= ?`,
	).run(now, devicePubkey, now)
	const rows = db
		.prepare(
			`SELECT * FROM phone_device_commands
			 WHERE device_pubkey = ? AND status = 'pending_confirmation' AND expires_at > ?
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
	const message = typeof payload.message === "string" ? payload.message.trim().slice(0, MAX_RESULT_MESSAGE) : ""
	const resultJson = JSON.stringify({ message: status === "expired" ? null : message || null })
	return (
		db
			.prepare(
				`UPDATE phone_device_commands
				 SET status = ?, completed_at = ?, completed_by = 'android_device', result_json = ?
				 WHERE id = ? AND device_pubkey = ? AND status = 'pending_confirmation' AND expires_at > ?`,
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
		 WHERE id = ? AND status = 'pending_confirmation' AND expires_at <= ?`,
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
	}
}
