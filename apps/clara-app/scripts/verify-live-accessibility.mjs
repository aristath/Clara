#!/usr/bin/env node

import Database from "better-sqlite3"
import { randomUUID } from "node:crypto"
import { homedir } from "node:os"
import { join } from "node:path"

const label = requiredEnv("CLARA_ACCESSIBILITY_DEVICE_LABEL", /^[^\r\n]{1,200}$/)
const user = requiredEnv("CLARA_ACCESSIBILITY_USER", /^[a-zA-Z0-9_-]+$/)
const startedAt = Number(requiredEnv("CLARA_ACCESSIBILITY_STARTED_AT", /^[0-9]+$/))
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
		"The live accessibility phone did not pair in time",
	)
} finally {
	appDb.close()
}

const sessions = new Database(join(claraDir, "users", user, ".sessions.sqlite"))
const id = randomUUID()
const now = Date.now()
const payload = {
	user_request: "Perform the external reviewed action",
	allowed_packages: [fixturePackage],
	steps: [
		{ id: "open", action: "launch", package_name: fixturePackage },
		{
			id: "tap",
			action: "click",
			package_name: fixturePackage,
			selector: { text: "Perform reviewed action", class_name: "android.widget.Button" },
		},
		{
			id: "verify",
			action: "wait",
			package_name: fixturePackage,
			selector: { content_description: "Reviewed action complete" },
			timeout_ms: 10_000,
		},
	],
	risk: "ordinary",
}
const commandQuery = sessions.prepare(
	`SELECT status, completed_by, result_json
	 FROM phone_device_commands WHERE id = ? AND device_pubkey = ?`,
)
const auditQuery = sessions.prepare(
	`SELECT event_type, step_id, package_name, detail_json
	 FROM phone_accessibility_audit
	 WHERE command_id = ? AND device_pubkey = ?
	 ORDER BY occurred_at, event_id`,
)

try {
	sessions
		.prepare(
			`INSERT INTO phone_device_commands
			 (id, device_pubkey, kind, payload_json, status, requested_by, confirmation_policy,
			  created_at, expires_at, completed_at, result_json)
			 VALUES (?, ?, 'accessibility_workflow', ?, 'pending_confirmation', 'live_acceptance',
			         'always', ?, ?, NULL, NULL)`,
		)
		.run(id, pubkey, JSON.stringify(payload), now, now + 10 * 60_000)

	let command = null
	await waitUntil(
		() => {
			command = commandQuery.get(id, pubkey) ?? null
			return command?.status !== "pending_confirmation"
		},
		240_000,
		"The reviewed accessibility workflow did not return through Clara",
	)
	if (command?.status !== "executed" || command.completed_by !== "android_device") {
		throw new Error(`The reviewed accessibility workflow ended as ${command?.status ?? "missing"}`)
	}
	const result = JSON.parse(command.result_json ?? "{}")
	if (result.message !== "Completed 3 reviewed device-control steps.") {
		throw new Error("Android returned the wrong accessibility workflow result")
	}

	let audit = []
	await waitUntil(
		() => {
			audit = auditQuery.all(id, pubkey)
			return audit.some((event) => event.event_type === "completed")
		},
		120_000,
		"Core did not retain the accessibility audit lifecycle",
	)
	const types = audit.map((event) => event.event_type)
	assertSubsequence(types, ["reviewed", "confirmed", "started", "step_started", "step_succeeded", "completed"])
	if (types.some((type) => ["blocked", "failed", "stopped"].includes(type))) {
		throw new Error("The successful accessibility lifecycle contains a failure event")
	}
	if (audit.filter((event) => event.event_type === "step_started").length !== 3) {
		throw new Error("Core did not retain all accessibility step starts")
	}
	if (audit.filter((event) => event.event_type === "step_succeeded").length !== 3) {
		throw new Error("Core did not retain all accessibility step results")
	}
	if (audit.some((event) => event.package_name && event.package_name !== fixturePackage)) {
		throw new Error("The accessibility audit escaped the reviewed application scope")
	}
	const serializedAudit = JSON.stringify(audit)
	if (serializedAudit.includes("Perform reviewed action") || serializedAudit.includes("Reviewed action complete")) {
		throw new Error("The accessibility audit retained selector contents")
	}

	console.log(
		JSON.stringify({
			auditEvents: audit.length,
			commandId: id,
			packageName: fixturePackage,
			status: command.status,
			stepsCompleted: 3,
		}),
	)
} finally {
	sessions.close()
}

function assertSubsequence(actual, expected) {
	let index = 0
	for (const value of actual) {
		if (value === expected[index]) index += 1
	}
	if (index !== expected.length) throw new Error(`Accessibility audit sequence is incomplete: ${actual.join(",")}`)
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
