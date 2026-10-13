import { getUserStateHandle } from "$lib/server/core/user-db"

type SessionsHandle = ReturnType<typeof getUserStateHandle>

export type MobileNotificationKind = "chat" | "proactive" | "problem"

export interface MobileNotificationInput {
	dedupeKey: string
	kind: MobileNotificationKind
	title: string
	body: string
	destination: string
	entityId?: string | null
	/** Omit to deliver to every paired phone; set to bind delivery to one phone. */
	devicePubkey?: string | null
	silent?: boolean
	createdAt?: number
	expiresAt?: number
}

export interface MobileNotificationRow {
	id: number
	dedupe_key: string
	kind: MobileNotificationKind
	title: string
	body: string
	destination: string
	entity_id: string | null
	target_device_pubkey: string | null
	silent: number
	created_at: number
	expires_at: number
}

const DEFAULT_TTL_MS = 7 * 24 * 60 * 60 * 1000
const MAX_PENDING_PER_DEVICE = 200

function trimmed(value: string, name: string, max: number): string {
	const result = value.trim()
	if (!result) throw new Error(`${name} is required`)
	return result.slice(0, max)
}

/** Queue a durable, deduplicated notification in the current user's database. */
export function enqueueMobileNotification(
	input: MobileNotificationInput,
	handle: SessionsHandle = getUserStateHandle(),
): number {
	const db = handle.db
	const now = input.createdAt ?? Date.now()
	const expiresAt = input.expiresAt ?? now + DEFAULT_TTL_MS
	let entityId = input.entityId?.trim().slice(0, 200)
	if (entityId === "") entityId = undefined
	let targetDevicePubkey = input.devicePubkey?.trim()
	if (targetDevicePubkey === "") targetDevicePubkey = undefined
	if (targetDevicePubkey && targetDevicePubkey.length > 200) throw new Error("devicePubkey is too long")
	if (!Number.isSafeInteger(now) || !Number.isSafeInteger(expiresAt) || expiresAt <= now) {
		throw new Error("notification expiry must be after creation")
	}
	db.prepare(`DELETE FROM mobile_notifications WHERE expires_at <= ?`).run(now)
	const result = db
		.prepare(
			`INSERT INTO mobile_notifications
			 (dedupe_key, kind, title, body, destination, entity_id, target_device_pubkey, silent, created_at, expires_at)
			 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
			 ON CONFLICT(dedupe_key) DO UPDATE SET
			   title = excluded.title,
			   body = excluded.body,
			   destination = excluded.destination,
			   entity_id = excluded.entity_id,
			   target_device_pubkey = excluded.target_device_pubkey,
			   silent = excluded.silent,
			   expires_at = excluded.expires_at
			 RETURNING id`,
		)
		.get(
			trimmed(input.dedupeKey, "dedupeKey", 200),
			input.kind,
			trimmed(input.title, "title", 160),
			trimmed(input.body, "body", 8_000),
			trimmed(input.destination, "destination", 40),
			entityId ?? null,
			targetDevicePubkey ?? null,
			input.silent === true ? 1 : 0,
			now,
			expiresAt,
		) as { id: number }
	return result.id
}

/** Pending rows are device-specific: one phone acknowledging never consumes another phone's copy. */
export function pendingMobileNotifications(
	devicePubkey: string,
	now = Date.now(),
	handle: SessionsHandle = getUserStateHandle(),
): MobileNotificationRow[] {
	const pubkey = trimmed(devicePubkey, "devicePubkey", 200)
	const db = handle.db
	db.prepare(`DELETE FROM mobile_notifications WHERE expires_at <= ?`).run(now)
	return db
		.prepare(
			`SELECT n.*
			 FROM mobile_notifications n
			 LEFT JOIN mobile_notification_receipts r
			   ON r.notification_id = n.id AND r.device_pubkey = ?
			 WHERE r.notification_id IS NULL
			   AND (n.target_device_pubkey IS NULL OR n.target_device_pubkey = ?)
			   AND n.expires_at > ?
			 ORDER BY n.id ASC
			 LIMIT ?`,
		)
		.all(pubkey, pubkey, now, MAX_PENDING_PER_DEVICE) as MobileNotificationRow[]
}

/** Acknowledge only rows that actually exist; safe to replay. */
export function acknowledgeMobileNotifications(
	devicePubkey: string,
	notificationIds: number[],
	deliveredAt = Date.now(),
	handle: SessionsHandle = getUserStateHandle(),
): number {
	const pubkey = trimmed(devicePubkey, "devicePubkey", 200)
	const ids = [...new Set(notificationIds)].filter((id) => Number.isSafeInteger(id) && id > 0).slice(0, 200)
	if (ids.length === 0) return 0
	const db = handle.db
	const insert = db.prepare(
		`INSERT OR IGNORE INTO mobile_notification_receipts (notification_id, device_pubkey, delivered_at)
		 SELECT id, ?, ? FROM mobile_notifications WHERE id = ?`,
	)
	return db.transaction(() => ids.reduce((count, id) => count + insert.run(pubkey, deliveredAt, id).changes, 0))()
}
