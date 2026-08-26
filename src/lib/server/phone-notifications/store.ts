import type { Database as DatabaseType } from "better-sqlite3"
import { getSessionsHandle } from "$lib/server/core/user-db"

export type PhoneNotificationLifecycle = "posted" | "updated" | "ranking"

export interface StoredPhoneNotification {
	record_key: string
	id: string
	device_pubkey: string
	package_name: string
	app_name: string
	channel_id: string | null
	category: string | null
	active: number
	posted_at: number
	updated_at: number
	removed_at: number | null
	removal_reason: number | null
	searchable_text: string
	payload_json: string
}

const DEFAULT_RETENTION_MS = 30 * 24 * 60 * 60 * 1000
const MAX_PAYLOAD_BYTES = 128 * 1024
const MAX_TEXT_FIELD = 24_000
const MAX_LABEL_FIELD = 500
const ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const PACKAGE = /^[A-Za-z][A-Za-z0-9_]*(?:\.[A-Za-z0-9_]+)+$/
const DEVICE_KEY = /^[A-Za-z0-9_+/=-]{16,256}$/

function object(value: unknown): Record<string, unknown> | null {
	return typeof value === "object" && value !== null && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: null
}

function requiredString(payload: Record<string, unknown>, key: string, max: number, pattern?: RegExp): string {
	const value = typeof payload[key] === "string" ? payload[key].trim() : ""
	if (!value || value.length > max || (pattern && !pattern.test(value)))
		throw new Error(`notification_${key}_invalid`)
	return value
}

function optionalString(value: unknown, max: number): string | null {
	if (value === null || value === undefined || value === "") return null
	if (typeof value !== "string") throw new Error("notification_text_invalid")
	const clean = value.trim()
	if (clean.length > max) throw new Error("notification_text_too_large")
	return clean || null
}

function timestamp(value: unknown, key: string): number {
	if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0) {
		throw new Error(`notification_${key}_invalid`)
	}
	return value
}

function lifecycle(value: unknown): PhoneNotificationLifecycle {
	if (value === "posted" || value === "updated" || value === "ranking") return value
	throw new Error("notification_lifecycle_invalid")
}

function encodePayload(payload: Record<string, unknown>): string {
	const encoded = JSON.stringify(payload)
	if (Buffer.byteLength(encoded, "utf8") > MAX_PAYLOAD_BYTES) throw new Error("notification_payload_too_large")
	return encoded
}

function textAt(value: unknown, key: string): string[] {
	const row = object(value)
	const item = row?.[key]
	return typeof item === "string" && item.trim() ? [item.trim().slice(0, MAX_TEXT_FIELD)] : []
}

function searchableText(payload: Record<string, unknown>): string {
	const values = new Set<string>()
	for (const key of ["appName", "packageName", "title", "text", "bigText", "subText", "conversationTitle"]) {
		for (const value of textAt(payload, key)) values.add(value)
	}
	for (const person of Array.isArray(payload.people) ? payload.people.slice(0, 50) : []) {
		for (const value of [...textAt(person, "name"), ...textAt(person, "uri")]) values.add(value)
	}
	for (const message of Array.isArray(payload.messages) ? payload.messages.slice(0, 100) : []) {
		for (const value of [...textAt(message, "text"), ...textAt(message, "sender")]) values.add(value)
	}
	return [...values].join("\n").slice(0, MAX_TEXT_FIELD * 2)
}

function recordKey(devicePubkey: string, id: string): string {
	if (!DEVICE_KEY.test(devicePubkey)) throw new Error("device_identity_invalid")
	return `${devicePubkey}:${id}`
}

export function prunePhoneNotificationHistory(
	now = Date.now(),
	db: DatabaseType = getSessionsHandle().db,
	retentionMs = DEFAULT_RETENTION_MS,
): number {
	if (!Number.isSafeInteger(now) || retentionMs <= 0) throw new Error("notification_retention_invalid")
	const cutoff = now - retentionMs
	return db
		.prepare(`DELETE FROM phone_notifications WHERE active = 0 AND COALESCE(removed_at, updated_at) < ?`)
		.run(cutoff).changes
}

export function upsertPhoneNotification(
	payload: Record<string, unknown>,
	devicePubkey: string,
	db: DatabaseType = getSessionsHandle().db,
): StoredPhoneNotification {
	const id = requiredString(payload, "id", 64, ID)
	const packageName = requiredString(payload, "packageName", MAX_LABEL_FIELD, PACKAGE)
	const appName = requiredString(payload, "appName", MAX_LABEL_FIELD)
	const channelId = optionalString(payload.channelId, MAX_LABEL_FIELD)
	const category = optionalString(payload.category, 100)
	const postedAt = timestamp(payload.postedAt, "posted_at")
	const observedAt = timestamp(payload.observedAt, "observed_at")
	const eventType = lifecycle(payload.lifecycle)
	const encoded = encodePayload(payload)
	const search = searchableText(payload)
	const key = recordKey(devicePubkey, id)

	const transaction = db.transaction(() => {
		prunePhoneNotificationHistory(observedAt, db)
		db.prepare(
			`INSERT INTO phone_notifications
			 (record_key, id, device_pubkey, package_name, app_name, channel_id, category, active,
			  posted_at, updated_at, removed_at, removal_reason, searchable_text, payload_json)
			 VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?, NULL, NULL, ?, ?)
			 ON CONFLICT(record_key) DO UPDATE SET
			   package_name = excluded.package_name,
			   app_name = excluded.app_name,
			   channel_id = excluded.channel_id,
			   category = excluded.category,
			   active = 1,
			   posted_at = MIN(phone_notifications.posted_at, excluded.posted_at),
			   updated_at = MAX(phone_notifications.updated_at, excluded.updated_at),
			   removed_at = NULL,
			   removal_reason = NULL,
			   searchable_text = excluded.searchable_text,
			   payload_json = excluded.payload_json`,
		).run(key, id, devicePubkey, packageName, appName, channelId, category, postedAt, observedAt, search, encoded)
		db.prepare(
			`INSERT INTO phone_notification_events (record_key, event_type, occurred_at, payload_json)
			 VALUES (?, ?, ?, ?)`,
		).run(key, eventType, observedAt, encoded)
	})
	transaction()
	return db.prepare(`SELECT * FROM phone_notifications WHERE record_key = ?`).get(key) as StoredPhoneNotification
}

export function removePhoneNotification(
	payload: Record<string, unknown>,
	devicePubkey: string,
	db: DatabaseType = getSessionsHandle().db,
): boolean {
	const id = requiredString(payload, "id", 64, ID)
	const removedAt = timestamp(payload.removedAt, "removed_at")
	const reason = payload.reason
	if (typeof reason !== "number" || !Number.isSafeInteger(reason) || reason < 0 || reason > 100) {
		throw new Error("notification_reason_invalid")
	}
	optionalString(payload.reasonName, 100)
	const encoded = encodePayload(payload)
	const key = recordKey(devicePubkey, id)
	const transaction = db.transaction(() => {
		const changed = db
			.prepare(
				`UPDATE phone_notifications
				 SET active = 0, updated_at = MAX(updated_at, ?), removed_at = ?, removal_reason = ?
				 WHERE record_key = ?`,
			)
			.run(removedAt, removedAt, reason, key).changes
		if (changed === 0) return false
		db.prepare(
			`INSERT INTO phone_notification_events (record_key, event_type, occurred_at, payload_json)
			 VALUES (?, 'removed', ?, ?)`,
		).run(key, removedAt, encoded)
		prunePhoneNotificationHistory(removedAt, db)
		return true
	})
	return transaction()
}
