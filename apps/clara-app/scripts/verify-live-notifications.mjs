#!/usr/bin/env node

import Database from "better-sqlite3"
import { randomUUID } from "node:crypto"
import { homedir } from "node:os"
import { join } from "node:path"

const label = requiredEnv("CLARA_NOTIFICATION_DEVICE_LABEL", /^[^\r\n]{1,200}$/)
const user = requiredEnv("CLARA_NOTIFICATION_USER", /^[a-zA-Z0-9_-]+$/)
const startedAt = Number(requiredEnv("CLARA_NOTIFICATION_STARTED_AT", /^[0-9]+$/))
const fixturePackage = "clara.release.smoke"
const claraDir = join(homedir(), ".clara")
const appDb = new Database(join(claraDir, "app.sqlite"), { readonly: true })
const deviceQuery = appDb.prepare(
	`SELECT pubkey FROM paired_devices
	 WHERE label = ? AND user = ? AND (created_at >= ? OR last_seen >= ?) AND revoked = 0
	 ORDER BY MAX(created_at, COALESCE(last_seen, 0)) DESC LIMIT 1`,
)

let pubkey = null
try {
	await waitUntil(
		() => {
			pubkey = deviceQuery.get(label, user, startedAt, startedAt)?.pubkey ?? null
			return typeof pubkey === "string" && pubkey.length > 0
		},
		180_000,
		"The live notification phone did not pair in time",
	)
} finally {
	appDb.close()
}

const sessions = new Database(join(claraDir, "users", user, ".sessions.sqlite"))
const notificationQuery = sessions.prepare(
	`SELECT record_key, id, active, payload_json FROM phone_notifications
	 WHERE device_pubkey = ? AND package_name = ? ORDER BY updated_at DESC`,
)
const eventQuery = sessions.prepare(
	`SELECT event_type, payload_json FROM phone_notification_events
	 WHERE record_key = ? ORDER BY occurred_at, event_id`,
)

try {
	let notification = null
	await waitUntil(
		() => {
			notification =
				notificationQuery.all(pubkey, fixturePackage).find((row) => {
					const payload = JSON.parse(row.payload_json)
					return row.active === 1 && payload.text === "live-notification-updated"
				}) ?? null
			return notification !== null
		},
		240_000,
		"Core did not receive the updated external notification through Clara",
	)
	const initialTypes = eventQuery.all(notification.record_key).map((event) => event.event_type)
	assertSubsequence(initialTypes, ["posted", "updated"])

	const commandId = randomUUID()
	const now = Date.now()
	sessions
		.prepare(
			`INSERT INTO phone_notification_commands
			 (id, record_key, device_pubkey, notification_id, action_type, action_id, input_text, snooze_ms,
			  status, requested_by, confirmation_policy, completed_by, created_at, expires_at, completed_at, result_json)
			 VALUES (?, ?, ?, ?, 'invoke', '0', 'Approved by Clara', NULL,
			         'pending_confirmation', 'live_acceptance', 'always', NULL, ?, ?, NULL, NULL)`,
		)
		.run(commandId, notification.record_key, pubkey, notification.id, now, now + 10 * 60_000)

	const commandQuery = sessions.prepare(
		`SELECT status, completed_by, result_json FROM phone_notification_commands WHERE id = ? AND device_pubkey = ?`,
	)
	let command = null
	await waitUntil(
		() => {
			command = commandQuery.get(commandId, pubkey) ?? null
			return command?.status !== "pending_confirmation"
		},
		240_000,
		"The confirmed notification reply did not return through Clara",
	)
	if (command?.status !== "executed" || command.completed_by !== "android_device") {
		throw new Error(
			`The notification reply ended as ${command?.status ?? "missing"}: ${command?.result_json ?? "no result"}`,
		)
	}
	const result = JSON.parse(command.result_json ?? "{}")
	if (result.status !== "executed" || result.message != null) {
		throw new Error("Android returned the wrong notification action result")
	}

	await waitUntil(
		() => {
			const current = sessions
				.prepare(`SELECT active FROM phone_notifications WHERE record_key = ?`)
				.get(notification.record_key)
			return (
				current?.active === 0 &&
				eventQuery.all(notification.record_key).some((event) => event.event_type === "removed")
			)
		},
		120_000,
		"Core did not retain the notification removal lifecycle",
	)
	const finalTypes = eventQuery.all(notification.record_key).map((event) => event.event_type)
	assertSubsequence(finalTypes, ["posted", "updated", "removed"])

	console.log(
		JSON.stringify({
			commandId,
			events: finalTypes,
			packageName: fixturePackage,
			status: command.status,
		}),
	)
} finally {
	sessions.close()
}

function assertSubsequence(actual, expected) {
	let index = 0
	for (const value of actual) if (value === expected[index]) index += 1
	if (index !== expected.length) throw new Error(`Notification lifecycle is incomplete: ${actual.join(",")}`)
}

async function waitUntil(predicate, timeoutMs, message) {
	const deadline = Date.now() + timeoutMs
	while (Date.now() < deadline) {
		if (predicate()) return
		await new Promise((resolve) => setTimeout(resolve, 250))
	}
	throw new Error(message)
}

function requiredEnv(name, pattern) {
	const value = process.env[name]?.trim() ?? ""
	if (!pattern.test(value)) throw new Error(`${name} is missing or invalid`)
	return value
}
