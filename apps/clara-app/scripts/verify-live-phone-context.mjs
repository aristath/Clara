#!/usr/bin/env node

import Database from "better-sqlite3"
import { randomUUID } from "node:crypto"
import { homedir } from "node:os"
import { join } from "node:path"

const label = requiredEnv("CLARA_CONTEXT_DEVICE_LABEL", /^[^\r\n]{1,200}$/)
const user = requiredEnv("CLARA_CONTEXT_USER", /^[a-zA-Z0-9_-]+$/)
const startedAt = Number(requiredEnv("CLARA_CONTEXT_STARTED_AT", /^[0-9]+$/))
const expectedLatitude = Number(requiredEnv("CLARA_CONTEXT_LATITUDE", /^-?[0-9]+(?:\.[0-9]+)?$/))
const expectedLongitude = Number(requiredEnv("CLARA_CONTEXT_LONGITUDE", /^-?[0-9]+(?:\.[0-9]+)?$/))
const claraDir = join(homedir(), ".clara")
const appDb = new Database(join(claraDir, "app.sqlite"), { readonly: true })
const deviceQuery = appDb.prepare(
	`SELECT pubkey FROM paired_devices
	 WHERE label = ? AND user = ? AND (created_at >= ? OR last_seen >= ?) AND revoked = 0
	 ORDER BY MAX(created_at, COALESCE(last_seen, 0)) DESC LIMIT 1`,
)

let pubkey = null
const pairingDeadline = Date.now() + 180_000
while (Date.now() < pairingDeadline) {
	pubkey = deviceQuery.get(label, user, startedAt, startedAt)?.pubkey ?? null
	if (typeof pubkey === "string" && pubkey.length > 0) break
	await delay(250)
}
appDb.close()
if (!pubkey) throw new Error("The live phone-context device did not pair in time")

const sessions = new Database(join(claraDir, "users", user, ".sessions.sqlite"))
const preferenceQuery = sessions.prepare(
	`SELECT location_mode, precision, retention_days FROM phone_context_preferences WHERE device_pubkey = ?`,
)
const insertCommand = sessions.prepare(
	`INSERT INTO phone_device_commands
	 (id, device_pubkey, kind, payload_json, status, requested_by, confirmation_policy,
	  created_at, expires_at, completed_at, result_json)
	 VALUES (?, ?, 'location_current', ?, 'pending_execution', 'live_acceptance', 'preauthorized', ?, ?, NULL, NULL)`,
)
const commandQuery = sessions.prepare(
	`SELECT status, completed_by, result_json FROM phone_device_commands WHERE id = ? AND device_pubkey = ?`,
)
const observationQuery = sessions.prepare(
	`SELECT kind, sensitivity, payload_json FROM phone_context_observations WHERE id = ? AND device_pubkey = ?`,
)

try {
	const precise = await exercisePrecision("precise")
	const approximate = await exercisePrecision("approximate")
	console.log(
		JSON.stringify({
			approximateCommandId: approximate.commandId,
			approximate: approximate.data,
			preciseCommandId: precise.commandId,
			precise: precise.data,
		}),
	)
} finally {
	sessions.close()
}

async function exercisePrecision(precision) {
	await waitUntil(
		() => {
			const row = preferenceQuery.get(pubkey)
			return row?.location_mode === "on_demand" && row?.precision === precision && row?.retention_days === 7
		},
		180_000,
		`Core did not receive ${precision} on-demand consent`,
	)
	const commandId = randomUUID()
	const now = Date.now()
	insertCommand.run(commandId, pubkey, JSON.stringify({ precision }), now, now + 10 * 60_000)
	let command = null
	await waitUntil(
		() => {
			command = commandQuery.get(commandId, pubkey) ?? null
			return command?.status !== "pending_execution"
		},
		180_000,
		`The ${precision} location command did not complete`,
	)
	if (command?.status !== "executed" || command.completed_by !== "android_device") {
		throw new Error(`The ${precision} location command ended as ${command?.status ?? "missing"}`)
	}
	const result = JSON.parse(command.result_json ?? "{}")
	if (result.observation_id !== commandId)
		throw new Error(`The ${precision} result did not reference its observation`)
	let observation = null
	await waitUntil(
		() => {
			observation = observationQuery.get(commandId, pubkey) ?? null
			return observation?.kind === "location"
		},
		180_000,
		`The ${precision} location observation did not reach Core`,
	)
	if (observation.sensitivity !== `${precision}_location`) {
		throw new Error(`The ${precision} observation has sensitivity ${observation.sensitivity}`)
	}
	const data = JSON.parse(observation.payload_json)
	if (data.precision !== precision || data.captureReason !== "current_request") {
		throw new Error(`The ${precision} observation provenance is incorrect`)
	}
	if (precision === "approximate") {
		if (!Number.isFinite(data.latitude) || data.latitude < -90 || data.latitude > 90)
			throw new Error(`Approximate latitude is invalid: ${data.latitude}`)
		if (!Number.isFinite(data.longitude) || data.longitude < -180 || data.longitude > 180)
			throw new Error(`Approximate longitude is invalid: ${data.longitude}`)
		if (data.latitude !== rounded(data.latitude) || data.longitude !== rounded(data.longitude))
			throw new Error(`Approximate coordinates were not reduced: ${data.latitude},${data.longitude}`)
		if (data.accuracyMeters < 1000) throw new Error("Approximate accuracy exposes excess precision")
		for (const field of ["altitudeMeters", "speedMetersPerSecond", "bearingDegrees"]) {
			if (field in data) throw new Error(`Approximate location exposed ${field}`)
		}
	} else {
		if (
			Math.abs(data.latitude - expectedLatitude) > 0.005 ||
			Math.abs(data.longitude - expectedLongitude) > 0.005
		) {
			throw new Error(`Precise coordinates do not match the emulator fixture: ${data.latitude},${data.longitude}`)
		}
		if (data.latitude === rounded(data.latitude) && data.longitude === rounded(data.longitude)) {
			throw new Error("Precise coordinates were reduced to approximate granularity")
		}
	}
	return { commandId, data }
}

async function waitUntil(predicate, timeoutMs, message) {
	const deadline = Date.now() + timeoutMs
	while (Date.now() < deadline) {
		if (predicate()) return
		await delay(250)
	}
	throw new Error(message)
}

function rounded(value) {
	return Math.round(value * 100) / 100
}

function requiredEnv(name, pattern) {
	const value = process.env[name]?.trim() ?? ""
	if (!pattern.test(value)) throw new Error(`${name} is missing or invalid`)
	return value
}

function delay(milliseconds) {
	return new Promise((resolve) => setTimeout(resolve, milliseconds))
}
