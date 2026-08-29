#!/usr/bin/env node

import Database from "better-sqlite3"
import { randomUUID } from "node:crypto"
import { mkdir, writeFile } from "node:fs/promises"
import { homedir } from "node:os"
import { join } from "node:path"

const label = requiredEnv("CLARA_SMOKE_DEVICE_LABEL", /^[^\r\n]{1,200}$/)
const user = requiredEnv("CLARA_SMOKE_USER", /^[a-zA-Z0-9_-]+$/)
const startedAt = Number(requiredEnv("CLARA_SMOKE_STARTED_AT", /^[0-9]+$/))
const commandKind = process.env.CLARA_SMOKE_COMMAND?.trim() || "call"
if (!["call", "message", "timer", "volume", "clipboard", "document"].includes(commandKind))
	throw new Error("CLARA_SMOKE_COMMAND is invalid")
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
if (!pubkey) throw new Error("The release-smoke phone did not pair in time")

const sessions = new Database(join(claraDir, "users", user, ".sessions.sqlite"))
const id = randomUUID()
const now = Date.now()
if (commandKind === "document") {
	await mkdir(join(claraDir, "release-smoke"), { recursive: true })
	await writeFile(join(claraDir, "release-smoke", "document.txt"), "Clara Tor document acceptance\nexact bytes\n")
}
sessions
	.prepare(
		`INSERT INTO phone_device_commands
		 (id, device_pubkey, kind, payload_json, status, created_at, expires_at, completed_at, result_json)
		 VALUES (?, ?, ?, ?, 'pending_confirmation', ?, ?, NULL, NULL)`,
	)
	.run(
		id,
		pubkey,
		commandKind === "timer"
			? "timer_start"
			: commandKind === "message"
				? "message_compose"
				: commandKind === "volume"
					? "volume_adjust"
					: commandKind === "clipboard"
						? "clipboard_write"
						: commandKind === "document"
							? "document_open"
							: "call_prepare",
		JSON.stringify(
			commandKind === "timer"
				? { seconds: 600, message: "Clara Tor acceptance" }
				: commandKind === "message"
					? { recipient: "+306900000000", body: "Clara Tor message acceptance" }
					: commandKind === "volume"
						? { stream: "media", action: "set", level_percent: 35 }
						: commandKind === "clipboard"
							? { text: "  Clara Tor clipboard acceptance\nexact  ", sensitive: true }
							: commandKind === "document"
								? { source: "workspace", path: "release-smoke/document.txt" }
								: { phone_number: "+306900000000" },
		),
		now,
		now + 60 * 60_000,
	)

const resultQuery = sessions.prepare(
	`SELECT status, result_json FROM phone_device_commands WHERE id = ? AND device_pubkey = ?`,
)
const resultDeadline = Date.now() + 120_000
let result = resultQuery.get(id, pubkey)
while (result?.status === "pending_confirmation" && Date.now() < resultDeadline) {
	await delay(250)
	result = resultQuery.get(id, pubkey)
}
sessions.close()
if (result?.status !== "executed") {
	throw new Error(`Release-smoke handoff ended as ${result?.status ?? "missing"}: ${result?.result_json ?? ""}`)
}
const detail = result.result_json ? JSON.parse(result.result_json) : {}
const expectedMessage =
	commandKind === "timer"
		? "Timer started in the clock app"
		: commandKind === "message"
			? "Message composer opened"
			: commandKind === "clipboard"
				? "Text copied to the Android clipboard."
				: commandKind === "document"
					? "Document handed to an Android viewer."
					: "Dialer opened"
if (
	commandKind === "volume"
		? typeof detail.message !== "string" || !/^Media volume is \d+%(?: \(muted\))?$/.test(detail.message)
		: detail.message !== expectedMessage
) {
	throw new Error(`Unexpected handoff result: ${result.result_json}`)
}
console.log(JSON.stringify({ id, status: result.status, message: detail.message }))

function requiredEnv(name, pattern) {
	const value = process.env[name]?.trim() ?? ""
	if (!pattern.test(value)) throw new Error(`${name} is missing or invalid`)
	return value
}

function delay(milliseconds) {
	return new Promise((resolve) => setTimeout(resolve, milliseconds))
}
