/**
 * Pipe paired-device store (M3). The registry is the box's record of which
 * devices may talk to the pipe: each device's Ed25519 pubkey (its identity),
 * the user it is bound to (verified by PIN at pairing), and the loopback
 * token minted at pairing (scoped to that user for core calls).
 *
 * Lost phone = credential compromise → revocation is first-class here
 * (single device or all), viewable from the web Connect screen.
 */

import { randomBytes } from "node:crypto"
import type { Database as DatabaseType } from "better-sqlite3"

export interface PairedDevice {
	id: number
	pubkey: string
	label: string
	user: string
	fcmToken: string | null
	lastEndpoint: string | null
	createdAt: number
	lastSeen: number | null
	revoked: boolean
}

export interface PairedDeviceRow {
	id: number
	pubkey: string
	label: string
	user: string
	token: string
	fcm_token: string | null
	last_endpoint: string | null
	created_at: number
	last_seen: number | null
	revoked: number
}

export function toPairedDevice(row: PairedDeviceRow): PairedDevice {
	return {
		id: row.id,
		pubkey: row.pubkey,
		label: row.label,
		user: row.user,
		fcmToken: row.fcm_token,
		lastEndpoint: row.last_endpoint,
		createdAt: row.created_at,
		lastSeen: row.last_seen,
		revoked: row.revoked === 1,
	}
}

export function buildPairedDevicesStore(db: DatabaseType) {
	const findByPubkey = db.prepare(
		`SELECT id, pubkey, label, user, token, fcm_token, last_endpoint, created_at, last_seen, revoked
		 FROM paired_devices WHERE pubkey = ?`,
	)
	const findById = db.prepare(
		`SELECT id, pubkey, label, user, token, fcm_token, last_endpoint, created_at, last_seen, revoked
		 FROM paired_devices WHERE id = ?`,
	)
	const findByToken = db.prepare(
		`SELECT id, pubkey, label, user, token, fcm_token, last_endpoint, created_at, last_seen, revoked
		 FROM paired_devices WHERE token = ?`,
	)
	const listAll = db.prepare(
		`SELECT id, pubkey, label, user, token, fcm_token, last_endpoint, created_at, last_seen, revoked
		 FROM paired_devices ORDER BY created_at`,
	)
	const insert = db.prepare(
		`INSERT INTO paired_devices (pubkey, label, user, token, created_at) VALUES (?, ?, ?, ?, ?)`,
	)
	const updateLastSeen = db.prepare(`UPDATE paired_devices SET last_seen = ? WHERE pubkey = ?`)
	const updateLastEndpoint = db.prepare(`UPDATE paired_devices SET last_endpoint = ? WHERE pubkey = ?`)
	const updateFcmToken = db.prepare(`UPDATE paired_devices SET fcm_token = ? WHERE pubkey = ?`)
	const revokeById = db.prepare(`UPDATE paired_devices SET revoked = 1 WHERE id = ?`)
	const revokeByPubkey = db.prepare(`UPDATE paired_devices SET revoked = 1 WHERE pubkey = ?`)
	const revokeAll = db.prepare(`UPDATE paired_devices SET revoked = 1 WHERE revoked = 0`)

	return {
		/** Find a live (non-revoked) device by pubkey, or null. */
		findDeviceByPubkey(pubkey: string): PairedDevice | null {
			const row = findByPubkey.get(pubkey) as PairedDeviceRow | undefined
			if (!row || row.revoked === 1) return null
			return toPairedDevice(row)
		},
		/** Find a live device by loopback token (bridge auth), or null. */
		findDeviceByToken(token: string): PairedDevice | null {
			const row = findByToken.get(token) as PairedDeviceRow | undefined
			if (!row || row.revoked === 1) return null
			return toPairedDevice(row)
		},
		/**
		 * Register a new device (pairing). The pubkey must not exist — a
		 * previously paired (and unrevoked) pubkey authenticates instead.
		 * Returns the new row's id, or null when the pubkey is already taken.
		 */
		registerDevice(pubkey: string, label: string, user: string): number | null {
			const existing = findByPubkey.get(pubkey) as PairedDeviceRow | undefined
			if (existing && existing.revoked !== 1) return null
			const token = randomBytes(32).toString("base64url")
			const now = Date.now()
			const info = insert.run(pubkey, label, user, token, now)
			return Number(info.lastInsertRowid)
		},
		/** Re-activate a previously revoked device with a fresh token (re-pairing). */
		repairDevice(pubkey: string, label: string, user: string): boolean {
			const existing = findByPubkey.get(pubkey) as PairedDeviceRow | undefined
			if (!existing) return false
			const token = randomBytes(32).toString("base64url")
			const result = db
				.prepare(`UPDATE paired_devices SET revoked = 0, label = ?, user = ?, token = ? WHERE pubkey = ?`)
				.run(label, user, token, pubkey)
			return result.changes === 1
		},
		listDevices(user?: string): PairedDevice[] {
			const rows = (
				user ? listAll.all().filter((r) => (r as PairedDeviceRow).user === user) : listAll.all()
			) as PairedDeviceRow[]
			return rows.map(toPairedDevice)
		},
		getDevice(id: number): PairedDevice | null {
			const row = findById.get(id) as PairedDeviceRow | undefined
			return row ? toPairedDevice(row) : null
		},
		revokeDevice(id: number): boolean {
			return revokeById.run(id).changes === 1
		},
		revokeDeviceByPubkey(pubkey: string): boolean {
			return revokeByPubkey.run(pubkey).changes === 1
		},
		revokeAllDevices(): number {
			return revokeAll.run().changes
		},
		touchLastSeen(pubkey: string): void {
			updateLastSeen.run(Date.now(), pubkey)
		},
		setLastEndpoint(pubkey: string, endpoint: string): void {
			updateLastEndpoint.run(endpoint, pubkey)
		},
		setFcmToken(pubkey: string, token: string): void {
			updateFcmToken.run(token, pubkey)
		},
	}
}

export type PairedDevicesStore = ReturnType<typeof buildPairedDevicesStore>
