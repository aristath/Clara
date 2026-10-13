import { randomUUID } from "node:crypto"
import type { Database as DatabaseType } from "better-sqlite3"
import { getUserStateHandle } from "$lib/server/core/user-db"

export type PhoneNotificationAction = "open" | "dismiss" | "snooze" | "invoke"
export type PhoneNotificationCommandStatus = "pending_confirmation" | "executed" | "denied" | "expired" | "failed"

export interface PhoneNotificationCommand {
	id: string
	record_key: string
	device_pubkey: string
	notification_id: string
	action_type: PhoneNotificationAction
	action_id: string | null
	input_text: string | null
	snooze_ms: number | null
	status: PhoneNotificationCommandStatus
	requested_by: string
	confirmation_policy: "always"
	completed_by: string | null
	created_at: number
	expires_at: number
	completed_at: number | null
	result_json: string | null
}

interface CurrentNotification {
	record_key: string
	id: string
	device_pubkey: string
	active: number
	payload_json: string
}

const COMMAND_TTL_MS = 10 * 60_000
const MAX_INPUT = 4_000
const MAX_RESULT = 2_000
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i

function object(value: unknown): Record<string, unknown> | null {
	return typeof value === "object" && value !== null && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: null
}

function notificationPayload(row: CurrentNotification): Record<string, unknown> {
	const parsed = object(JSON.parse(row.payload_json))
	if (!parsed) throw new Error("notification_payload_invalid")
	return parsed
}

function currentNotification(id: string, db: DatabaseType, devicePubkey?: string): CurrentNotification {
	if (!UUID.test(id)) throw new Error("notification_id_invalid")
	const rows = db
		.prepare(
			`SELECT record_key, id, device_pubkey, active, payload_json
			 FROM phone_notifications
			 WHERE id = ? AND (? IS NULL OR device_pubkey = ?)
			 ORDER BY device_pubkey`,
		)
		.all(id, devicePubkey ?? null, devicePubkey ?? null) as CurrentNotification[]
	if (rows.length === 0) throw new Error("notification_not_found")
	if (rows.length > 1) throw new Error("notification_device_required")
	if (rows[0].active !== 1) throw new Error("notification_not_active")
	return rows[0]
}

function actionMetadata(payload: Record<string, unknown>, actionId: string): Record<string, unknown> | null {
	for (const raw of Array.isArray(payload.actions) ? payload.actions : []) {
		const action = object(raw)
		if (action?.id === actionId) return action
	}
	return null
}

export function queuePhoneNotificationCommand(
	args: {
		notificationId: string
		action: PhoneNotificationAction
		actionId?: string
		inputText?: string
		snoozeMs?: number
		devicePubkey?: string
		requestedBy?: string
	},
	now = Date.now(),
	db: DatabaseType = getUserStateHandle().db,
): PhoneNotificationCommand {
	const row = currentNotification(args.notificationId, db, args.devicePubkey)
	const payload = notificationPayload(row)
	if (!(["open", "dismiss", "snooze", "invoke"] as string[]).includes(args.action)) {
		throw new Error("notification_action_invalid")
	}
	const actionIdValue = args.actionId?.trim() ?? null
	const inputTextValue = args.inputText?.trim() ?? null
	const requestedByValue = args.requestedBy?.trim() ?? ""
	const requestedBy = requestedByValue === "" ? "clara" : requestedByValue
	if (requestedBy.length > 200) throw new Error("notification_requested_by_invalid")
	const actionId = actionIdValue === "" ? null : actionIdValue
	const inputText = inputTextValue === "" ? null : inputTextValue
	if (inputText && inputText.length > MAX_INPUT) throw new Error("notification_input_too_large")
	let snoozeMs: number | null = null

	if (args.action === "open" && payload.contentIntent !== true) throw new Error("notification_open_unavailable")
	if (args.action === "dismiss" && payload.clearable !== true) throw new Error("notification_dismiss_unavailable")
	if (args.action === "snooze") {
		if (
			!Number.isSafeInteger(args.snoozeMs) ||
			(args.snoozeMs ?? 0) < 60_000 ||
			(args.snoozeMs ?? 0) > 7 * 24 * 60 * 60_000
		) {
			throw new Error("notification_snooze_invalid")
		}
		snoozeMs = args.snoozeMs!
	}
	if (args.action === "invoke") {
		if (!actionId) throw new Error("notification_action_id_required")
		const metadata = actionMetadata(payload, actionId)
		if (!metadata) throw new Error("notification_action_unavailable")
		const supportsFreeFormReply =
			metadata.remoteInput === true &&
			(Array.isArray(metadata.remoteInputs) ? metadata.remoteInputs : []).some(
				(raw) => object(raw)?.freeForm === true,
			)
		if (inputText && !supportsFreeFormReply) throw new Error("notification_reply_unavailable")
		if (!inputText && metadata.remoteInput === true) throw new Error("notification_reply_required")
	}
	if (args.action !== "invoke" && (actionId || inputText)) throw new Error("notification_action_arguments_invalid")
	if (args.action !== "snooze" && args.snoozeMs !== undefined)
		throw new Error("notification_action_arguments_invalid")

	const existing = db
		.prepare(
			`SELECT * FROM phone_notification_commands
			 WHERE record_key = ? AND action_type = ? AND COALESCE(action_id, '') = COALESCE(?, '')
			   AND COALESCE(input_text, '') = COALESCE(?, '') AND COALESCE(snooze_ms, -1) = COALESCE(?, -1)
			   AND status = 'pending_confirmation' AND expires_at > ?
			 ORDER BY created_at DESC LIMIT 1`,
		)
		.get(row.record_key, args.action, actionId, inputText, snoozeMs, now) as PhoneNotificationCommand | undefined
	if (existing) return existing

	const command: PhoneNotificationCommand = {
		id: randomUUID(),
		record_key: row.record_key,
		device_pubkey: row.device_pubkey,
		notification_id: row.id,
		action_type: args.action,
		action_id: actionId,
		input_text: inputText,
		snooze_ms: snoozeMs,
		status: "pending_confirmation",
		requested_by: requestedBy,
		confirmation_policy: "always",
		completed_by: null,
		created_at: now,
		expires_at: now + COMMAND_TTL_MS,
		completed_at: null,
		result_json: null,
	}
	db.prepare(
		`INSERT INTO phone_notification_commands
		 (id, record_key, device_pubkey, notification_id, action_type, action_id, input_text, snooze_ms,
		  status, requested_by, confirmation_policy, completed_by, created_at, expires_at, completed_at, result_json)
		 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, NULL, NULL)`,
	).run(
		command.id,
		command.record_key,
		command.device_pubkey,
		command.notification_id,
		command.action_type,
		command.action_id,
		command.input_text,
		command.snooze_ms,
		command.status,
		command.requested_by,
		command.confirmation_policy,
		command.created_at,
		command.expires_at,
	)
	return command
}

export function pendingPhoneNotificationCommands(
	devicePubkey: string,
	now = Date.now(),
	db: DatabaseType = getUserStateHandle().db,
): Record<string, unknown>[] {
	db.prepare(
		`UPDATE phone_notification_commands SET status = 'expired', completed_at = ?
		 WHERE device_pubkey = ? AND status = 'pending_confirmation' AND expires_at <= ?`,
	).run(now, devicePubkey, now)
	return (
		db
			.prepare(
				`SELECT c.*, n.package_name, n.app_name, n.payload_json
			 FROM phone_notification_commands c
			 JOIN phone_notifications n ON n.record_key = c.record_key
			 WHERE c.device_pubkey = ? AND c.status = 'pending_confirmation' AND c.expires_at > ?
			 ORDER BY c.created_at`,
			)
			.all(devicePubkey, now) as (PhoneNotificationCommand & {
			package_name: string
			app_name: string
			payload_json: string
		})[]
	).map((command) => {
		const payload = object(JSON.parse(command.payload_json)) ?? {}
		return {
			id: command.id,
			notification_id: command.notification_id,
			action: command.action_type,
			action_id: command.action_id,
			input_text: command.input_text,
			snooze_ms: command.snooze_ms,
			app_name: command.app_name,
			package_name: command.package_name,
			requested_by: command.requested_by,
			confirmation_policy: command.confirmation_policy,
			title: typeof payload.title === "string" ? payload.title : null,
			action_title: command.action_id ? (actionMetadata(payload, command.action_id)?.title ?? null) : null,
			created_at: command.created_at,
			expires_at: command.expires_at,
		}
	})
}

export function completePhoneNotificationCommand(
	payload: Record<string, unknown>,
	devicePubkey: string,
	now = Date.now(),
	db: DatabaseType = getUserStateHandle().db,
): boolean {
	const id = typeof payload.id === "string" && UUID.test(payload.id) ? payload.id : ""
	if (!id) throw new Error("notification_command_id_invalid")
	const status = payload.status
	if (status !== "executed" && status !== "denied" && status !== "expired" && status !== "failed") {
		throw new Error("notification_command_status_invalid")
	}
	const pending = db
		.prepare(
			`SELECT expires_at FROM phone_notification_commands
			 WHERE id = ? AND device_pubkey = ? AND status = 'pending_confirmation'`,
		)
		.get(id, devicePubkey) as { expires_at: number } | undefined
	if (!pending) return false
	const terminalStatus = pending.expires_at <= now ? "expired" : status
	const message = typeof payload.message === "string" ? payload.message.trim().slice(0, MAX_RESULT) : null
	const encoded = JSON.stringify({
		status: terminalStatus,
		message: terminalStatus === "expired" ? null : message,
	})
	return (
		db
			.prepare(
				`UPDATE phone_notification_commands
				 SET status = ?, completed_at = ?, completed_by = 'android_device', result_json = ?
			 WHERE id = ? AND device_pubkey = ? AND status = 'pending_confirmation'`,
			)
			.run(terminalStatus, now, encoded, id, devicePubkey).changes === 1
	)
}

export function phoneNotificationCommandStatus(
	id: string,
	db: DatabaseType = getUserStateHandle().db,
): Record<string, unknown> | null {
	if (!UUID.test(id)) throw new Error("notification_command_id_invalid")
	const command = db
		.prepare(
			`SELECT id, notification_id, action_type, action_id, status, requested_by, confirmation_policy,
			        completed_by, created_at, expires_at, completed_at, result_json
			 FROM phone_notification_commands WHERE id = ?`,
		)
		.get(id) as (PhoneNotificationCommand & { result_json: string | null }) | undefined
	if (!command) return null
	const result = command.result_json ? object(JSON.parse(command.result_json)) : null
	return {
		id: command.id,
		notification_id: command.notification_id,
		action: command.action_type,
		action_id: command.action_id,
		status: command.status,
		requested_by: command.requested_by,
		confirmation_policy: command.confirmation_policy,
		completed_by: command.completed_by,
		created_at: command.created_at,
		expires_at: command.expires_at,
		completed_at: command.completed_at,
		message: typeof result?.message === "string" ? result.message : null,
	}
}
