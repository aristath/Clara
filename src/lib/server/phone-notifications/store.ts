import { key as importDeviceKey } from "../files/records"
import { getPhoneNotificationStore } from "./persistence"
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

const DAY_MS = 24 * 60 * 60 * 1000
const DEFAULT_RETENTION_DAYS = 30
const MAX_RETENTION_DAYS = 3650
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

function deviceKey(devicePubkey: string): string {
	if (!DEVICE_KEY.test(devicePubkey)) throw new Error("device_identity_invalid")
	return devicePubkey
}

export function phoneNotificationRetentionDays(devicePubkey: string, store = getPhoneNotificationStore()): number {
	return store.preferences(deviceKey(devicePubkey))?.retention_days ?? DEFAULT_RETENTION_DAYS
}
export function prunePhoneNotificationHistory(
	now = Date.now(),
	store = getPhoneNotificationStore(),
	retentionMs = DEFAULT_RETENTION_DAYS * DAY_MS,
	devicePubkey?: string,
): number {
	if (!Number.isSafeInteger(now) || retentionMs <= 0) throw new Error("notification_retention_invalid")
	if (devicePubkey !== undefined) deviceKey(devicePubkey)
	return store.atomic(() => {
		const rows = store
			.metadata("items", devicePubkey)
			.filter((row) => row.active === 0 && (row.removed_at ?? row.updated_at) < now - retentionMs)
		for (const row of rows) store.removeItem(row.device_pubkey, row.id)
		return rows.length
	})
}
export function configurePhoneNotificationHistory(
	payload: Record<string, unknown>,
	devicePubkey: string,
	now = Date.now(),
	store = getPhoneNotificationStore(),
): { retentionDays: number; pruned: number } {
	const key = deviceKey(devicePubkey),
		retentionDays = payload.retentionDays
	if (
		typeof retentionDays !== "number" ||
		!Number.isSafeInteger(retentionDays) ||
		retentionDays < 1 ||
		retentionDays > MAX_RETENTION_DAYS ||
		!Number.isSafeInteger(now) ||
		now <= 0
	)
		throw new Error("notification_retention_invalid")
	return store.atomic(() => {
		const previous = store.preferences(key)
		store.savePreferences({
			device_pubkey: key,
			retention_days: retentionDays,
			updated_at: Math.max(previous?.updated_at ?? 0, now),
		})
		return { retentionDays, pruned: prunePhoneNotificationHistory(now, store, retentionDays * DAY_MS, key) }
	})
}
export function purgePhoneNotificationHistory(
	payload: Record<string, unknown>,
	devicePubkey: string,
	store = getPhoneNotificationStore(),
): { deleted: number } {
	if (payload.scope !== "all") throw new Error("notification_purge_scope_invalid")
	const device = deviceKey(devicePubkey)
	return store.atomic(() => {
		const rows = store.metadata("items", device)
		for (const row of rows) store.removeItem(device, row.id)
		return { deleted: rows.length }
	})
}
export function purgePhoneNotificationsForDevice(
	devicePubkey: string,
	store = getPhoneNotificationStore(),
): { notifications: number; preferences: number } {
	const device = deviceKey(devicePubkey)
	return store.atomic(() => {
		const prefs = store.preferences(device),
			result = purgePhoneNotificationHistory({ scope: "all" }, device, store)
		if (prefs) store.files.remove(`devices/${importDeviceKey(device)}/preferences.json`)
		const entry = store.device(device)
		if (entry) {
			const { revokeRequestedAt: _, ...rest } = entry
			store.files.write(`devices/${importDeviceKey(device)}/meta.json`, rest)
		}
		return { notifications: result.deleted, preferences: prefs ? 1 : 0 }
	})
}
export function upsertPhoneNotification(
	payload: Record<string, unknown>,
	devicePubkey: string,
	store = getPhoneNotificationStore(),
): StoredPhoneNotification {
	const id = requiredString(payload, "id", 64, ID),
		packageName = requiredString(payload, "packageName", MAX_LABEL_FIELD, PACKAGE),
		appName = requiredString(payload, "appName", MAX_LABEL_FIELD),
		channelId = optionalString(payload.channelId, MAX_LABEL_FIELD),
		category = optionalString(payload.category, 100),
		postedAt = timestamp(payload.postedAt, "posted_at"),
		observedAt = timestamp(payload.observedAt, "observed_at"),
		eventType = lifecycle(payload.lifecycle),
		encoded = encodePayload(payload),
		search = searchableText(payload),
		key = recordKey(devicePubkey, id)
	return store.atomic(() => {
		prunePhoneNotificationHistory(
			observedAt,
			store,
			phoneNotificationRetentionDays(devicePubkey, store) * DAY_MS,
			devicePubkey,
		)
		const current = store.item(devicePubkey, id)
		if (!current || observedAt >= current.updated_at)
			store.saveItem({
				record_key: key,
				id,
				device_pubkey: devicePubkey,
				package_name: packageName,
				app_name: appName,
				channel_id: channelId,
				category,
				active: 1,
				posted_at: Math.min(current?.posted_at ?? postedAt, postedAt),
				updated_at: Math.max(current?.updated_at ?? observedAt, observedAt),
				removed_at: null,
				removal_reason: null,
				searchable_text: search,
				payload_json: encoded,
			})
		store.saveEvent(devicePubkey, {
			event_id: store.allocate("nextEventId"),
			record_key: key,
			event_type: eventType,
			occurred_at: observedAt,
			payload_json: encoded,
		})
		return store.item(devicePubkey, id)!
	})
}
export function removePhoneNotification(
	payload: Record<string, unknown>,
	devicePubkey: string,
	store = getPhoneNotificationStore(),
): boolean {
	const id = requiredString(payload, "id", 64, ID),
		removedAt = timestamp(payload.removedAt, "removed_at"),
		reason = payload.reason
	if (typeof reason !== "number" || !Number.isSafeInteger(reason) || reason < 0 || reason > 100)
		throw new Error("notification_reason_invalid")
	optionalString(payload.reasonName, 100)
	const encoded = encodePayload(payload),
		key = recordKey(devicePubkey, id)
	return store.atomic(() => {
		const row = store.item(devicePubkey, id)
		if (row?.active !== 1 || row.updated_at > removedAt) return false
		store.saveItem({
			...row,
			active: 0,
			updated_at: Math.max(row.updated_at, removedAt),
			removed_at: removedAt,
			removal_reason: reason,
		})
		store.saveEvent(devicePubkey, {
			event_id: store.allocate("nextEventId"),
			record_key: key,
			event_type: "removed",
			occurred_at: removedAt,
			payload_json: encoded,
		})
		prunePhoneNotificationHistory(
			removedAt,
			store,
			phoneNotificationRetentionDays(devicePubkey, store) * DAY_MS,
			devicePubkey,
		)
		return true
	})
}
