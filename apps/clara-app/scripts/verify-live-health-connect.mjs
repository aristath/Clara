#!/usr/bin/env node

import Database from "better-sqlite3"
import { randomUUID } from "node:crypto"
import { homedir } from "node:os"
import { join } from "node:path"

const label = requiredEnv("CLARA_HEALTH_DEVICE_LABEL", /^[^\r\n]{1,200}$/)
const user = requiredEnv("CLARA_HEALTH_USER", /^[a-zA-Z0-9_-]+$/)
const startedAt = Number(requiredEnv("CLARA_HEALTH_STARTED_AT", /^[0-9]+$/))
const externalClientRecordId = requiredEnv("CLARA_HEALTH_EXTERNAL_RECORD", /^[a-zA-Z0-9_.:-]{1,200}$/)
const expectedSteps = Number(requiredEnv("CLARA_HEALTH_STEPS", /^[0-9]+$/))
const fixturePackage = "clara.app.healthfixture"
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
		"The live Health Connect phone did not pair in time",
	)
} finally {
	appDb.close()
}

const sessions = new Database(join(claraDir, "users", user, ".sessions.sqlite"))
const preferenceQuery = sessions.prepare(
	`SELECT enabled, read_types_json, write_types_json, history_days, background_read,
	        retention_days, last_sync_at
	 FROM phone_health_preferences WHERE device_pubkey = ?`,
)
const recordQuery = sessions.prepare(
	`SELECT record_id, record_type, data_origin, client_record_id, client_record_version,
	        source_is_clara, payload_json
	 FROM phone_health_records
	 WHERE device_pubkey = ? AND client_record_id = ?`,
)
const typeCountQuery = sessions.prepare(
	`SELECT COUNT(*) AS count FROM phone_health_records WHERE device_pubkey = ? AND record_type = ?`,
)
const allCountQuery = sessions.prepare(`SELECT COUNT(*) AS count FROM phone_health_records WHERE device_pubkey = ?`)
const insertCommand = sessions.prepare(
	`INSERT INTO phone_device_commands
	 (id, device_pubkey, kind, payload_json, status, requested_by, confirmation_policy,
	  created_at, expires_at, completed_at, result_json)
	 VALUES (?, ?, 'health_write', ?, 'pending_confirmation', 'live_acceptance', 'biometric', ?, ?, NULL, NULL)`,
)
const commandQuery = sessions.prepare(
	`SELECT status, completed_by, result_json FROM phone_device_commands WHERE id = ? AND device_pubkey = ?`,
)

try {
	let external = null
	await waitUntil(
		() => {
			const preferences = preferenceQuery.get(pubkey)
			if (!hasExactAuthority(preferences, ["steps", "weight"], ["weight"])) return false
			external = recordQuery.get(pubkey, externalClientRecordId) ?? null
			return external !== null
		},
		240_000,
		"Core did not receive the real external Health Connect record and exact authority",
	)
	assertExternalRecord(external)

	const firstCommandId = insertWeightCommand(74.3)
	let firstCommand = null
	let claraRecord = null
	await waitUntil(
		() => {
			firstCommand = commandQuery.get(firstCommandId, pubkey) ?? null
			claraRecord = recordQuery.get(pubkey, `clara-health:${firstCommandId}`) ?? null
			return firstCommand?.status === "executed" && claraRecord !== null
		},
		240_000,
		"The reviewed Clara Health Connect write did not complete and return through Clara",
	)
	assertExecuted(firstCommand)
	assertClaraRecord(claraRecord, firstCommandId)

	const barrierCommandId = insertWeightCommand(75.5)
	let barrier = null
	await waitUntil(
		() => {
			barrier = commandQuery.get(barrierCommandId, pubkey) ?? null
			return barrier?.status === "denied"
		},
		180_000,
		"The Health Connect synchronization barrier was not denied on Android",
	)
	if (barrier.completed_by !== "android_device")
		throw new Error("The denied Health Connect request has the wrong actor")

	await waitUntil(
		() => {
			const preferences = preferenceQuery.get(pubkey)
			return (
				hasExactAuthority(preferences, ["weight"], ["weight"]) &&
				Number(typeCountQuery.get(pubkey, "steps")?.count ?? -1) === 0
			)
		},
		180_000,
		"Revoking Android step access did not contract Core authority and delete retained steps",
	)
	await waitUntil(
		() => Number(allCountQuery.get(pubkey)?.count ?? -1) === 0,
		180_000,
		"The explicit retained-health deletion did not remove Clara's Core copies",
	)
	const finalPreferences = preferenceQuery.get(pubkey)
	if (finalPreferences?.retention_days !== 365 || !Number.isSafeInteger(finalPreferences.last_sync_at)) {
		throw new Error("Core did not retain the visible Health Connect retention and last-sync state")
	}

	console.log(
		JSON.stringify({
			barrierCommandId,
			claraRecordId: claraRecord.record_id,
			externalOrigin: external.data_origin,
			firstCommandId,
			lastSyncAt: finalPreferences.last_sync_at,
			remainingRecords: 0,
		}),
	)
} finally {
	sessions.close()
}

function insertWeightCommand(kilograms) {
	const id = randomUUID()
	const now = Date.now()
	insertCommand.run(
		id,
		pubkey,
		JSON.stringify({ record_type: "weight", time: now - 1_000, values: { kilograms } }),
		now,
		now + 10 * 60_000,
	)
	return id
}

function assertExternalRecord(record) {
	if (record.record_type !== "steps" || record.data_origin !== fixturePackage || record.source_is_clara !== 0) {
		throw new Error("Core lost the external Health Connect source attribution")
	}
	if (record.client_record_id !== externalClientRecordId || record.client_record_version !== 1) {
		throw new Error("Core did not retain the external record's idempotency metadata")
	}
	const payload = JSON.parse(record.payload_json)
	if (payload.values?.count !== expectedSteps)
		throw new Error("The external step count changed during synchronization")
}

function assertExecuted(command) {
	if (command?.status !== "executed" || command.completed_by !== "android_device") {
		throw new Error(`The reviewed Health Connect command ended as ${command?.status ?? "missing"}`)
	}
	const result = JSON.parse(command.result_json ?? "{}")
	if (typeof result.health_record_id !== "string" || result.health_record_id.length === 0) {
		throw new Error("Android did not report the real Health Connect record id")
	}
}

function assertClaraRecord(record, commandId) {
	if (record.record_type !== "weight" || record.data_origin !== "clara.app" || record.source_is_clara !== 1) {
		throw new Error("The reviewed record does not have Clara source attribution")
	}
	if (record.client_record_id !== `clara-health:${commandId}`) {
		throw new Error("The reviewed record lost its Clara idempotency key")
	}
	const payload = JSON.parse(record.payload_json)
	if (Math.abs(payload.values?.kilograms - 74.3) > 0.000001) {
		throw new Error("The reviewed weight changed during synchronization")
	}
}

function hasExactAuthority(preferences, readTypes, writeTypes) {
	if (preferences?.enabled !== 1 || preferences.history_days !== 30 || preferences.background_read !== 0) return false
	return (
		JSON.stringify(JSON.parse(preferences.read_types_json)) === JSON.stringify(readTypes) &&
		JSON.stringify(JSON.parse(preferences.write_types_json)) === JSON.stringify(writeTypes)
	)
}

async function waitUntil(predicate, timeoutMs, message) {
	const deadline = Date.now() + timeoutMs
	while (Date.now() < deadline) {
		if (predicate()) return
		await delay(250)
	}
	throw new Error(message)
}

function requiredEnv(name, pattern) {
	const value = process.env[name]?.trim() ?? ""
	if (!pattern.test(value)) throw new Error(`${name} is missing or invalid`)
	return value
}

function delay(milliseconds) {
	return new Promise((resolve) => setTimeout(resolve, milliseconds))
}
