#!/usr/bin/env node

import Database from "better-sqlite3"
import { randomUUID } from "node:crypto"
import { homedir } from "node:os"
import { join } from "node:path"

const label = requiredEnv("CLARA_BACKGROUND_SMOKE_DEVICE_LABEL", /^[^\r\n]{1,200}$/)
const user = requiredEnv("CLARA_BACKGROUND_SMOKE_USER", /^[a-zA-Z0-9_-]+$/)
const startedAt = Number(requiredEnv("CLARA_BACKGROUND_SMOKE_STARTED_AT", /^[0-9]+$/))
const title = requiredEnv("CLARA_BACKGROUND_SMOKE_TITLE", /^[^\r\n]{1,200}$/)
const timeoutMs = boundedIntegerEnv("CLARA_BACKGROUND_SMOKE_TIMEOUT_MS", 2_700_000, 60_000, 5_400_000)
const claraDir = join(homedir(), ".clara")
const appDb = new Database(join(claraDir, "app.sqlite"), { readonly: true })
const deviceQuery = appDb.prepare(
	`SELECT pubkey FROM paired_devices
	 WHERE label = ? AND user = ? AND (created_at >= ? OR last_seen >= ?) AND revoked = 0
	 ORDER BY MAX(created_at, COALESCE(last_seen, 0)) DESC LIMIT 1`,
)

let pubkey = null
const pairingDeadline = Date.now() + 120_000
while (Date.now() < pairingDeadline) {
	pubkey = deviceQuery.get(label, user, startedAt, startedAt)?.pubkey ?? null
	if (typeof pubkey === "string" && pubkey.length > 0) break
	await delay(250)
}
appDb.close()
if (!pubkey) throw new Error("The background-smoke phone did not pair in time")

const sessions = new Database(join(claraDir, "users", user, ".sessions.sqlite"))
const dedupeKey = `phone-background-smoke:${randomUUID()}`
const now = Date.now()
const inserted = sessions
	.prepare(
		`INSERT INTO mobile_notifications
		 (dedupe_key, kind, title, body, destination, entity_id, target_device_pubkey, silent, created_at, expires_at)
		 VALUES (?, 'proactive', ?, ?, 'DIAGNOSTICS', NULL, ?, 1, ?, ?)`,
	)
	.run(
		dedupeKey,
		title,
		"Silent physical-phone acceptance notice. It can be dismissed after the test.",
		pubkey,
		now,
		now + timeoutMs + 10 * 60_000,
	)
const notificationId = Number(inserted.lastInsertRowid)
if (!Number.isSafeInteger(notificationId) || notificationId <= 0)
	throw new Error("Could not queue a safe notification id")

const removeFixture = sessions.transaction(() => {
	sessions.prepare(`DELETE FROM mobile_notification_receipts WHERE notification_id = ?`).run(notificationId)
	sessions.prepare(`DELETE FROM mobile_notifications WHERE id = ? AND dedupe_key = ?`).run(notificationId, dedupeKey)
})
let cleaned = false
function cleanup() {
	if (cleaned) return
	cleaned = true
	removeFixture()
	sessions.close()
}
for (const signal of ["SIGINT", "SIGTERM"]) {
	process.once(signal, () => {
		cleanup()
		process.exit(signal === "SIGINT" ? 130 : 143)
	})
}

try {
	console.log(JSON.stringify({ event: "queued", notificationId, title }))
	const receiptQuery = sessions.prepare(
		`SELECT delivered_at FROM mobile_notification_receipts
		 WHERE notification_id = ? AND device_pubkey = ?`,
	)
	const receiptDeadline = Date.now() + timeoutMs
	let receipt = receiptQuery.get(notificationId, pubkey)
	while (!receipt && Date.now() < receiptDeadline) {
		await delay(1_000)
		receipt = receiptQuery.get(notificationId, pubkey)
	}
	if (!receipt) throw new Error("The inactive phone did not acknowledge the notification before the deadline")
	console.log(JSON.stringify({ event: "acknowledged", notificationId, deliveredAt: receipt.delivered_at }))
} finally {
	cleanup()
}

function requiredEnv(name, pattern) {
	const value = process.env[name]?.trim() ?? ""
	if (!pattern.test(value)) throw new Error(`${name} is missing or invalid`)
	return value
}

function boundedIntegerEnv(name, fallback, minimum, maximum) {
	const raw = process.env[name]?.trim()
	if (!raw) return fallback
	if (!/^[0-9]+$/.test(raw)) throw new Error(`${name} must be an integer`)
	const value = Number(raw)
	if (!Number.isSafeInteger(value) || value < minimum || value > maximum) {
		throw new Error(`${name} must be between ${minimum} and ${maximum}`)
	}
	return value
}

function delay(milliseconds) {
	return new Promise((resolve) => setTimeout(resolve, milliseconds))
}
