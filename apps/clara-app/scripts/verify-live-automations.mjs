#!/usr/bin/env node

import Database from "better-sqlite3"
import { createHash } from "node:crypto"
import { homedir } from "node:os"
import { join } from "node:path"

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
const mode = requiredEnv("CLARA_AUTOMATION_MODE", /^(verify|cleanup)$/)
const user = requiredEnv("CLARA_AUTOMATION_USER", /^[a-zA-Z0-9_-]+$/)
const ruleId = requiredEnv("CLARA_AUTOMATION_RULE_ID", UUID)
const eventId = requiredEnv("CLARA_AUTOMATION_EVENT_ID", UUID)
const claraDir = join(homedir(), ".clara")
const sessionsPath = join(claraDir, "users", user, ".sessions.sqlite")

if (mode === "cleanup") {
	cleanup()
	process.exit(0)
}

const label = requiredEnv("CLARA_AUTOMATION_DEVICE_LABEL", /^[^\r\n]{1,200}$/)
const startedAt = Number(requiredEnv("CLARA_AUTOMATION_STARTED_AT", /^[0-9]+$/))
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
if (!pubkey) throw new Error("The live automation phone did not pair in time")
const triggerEventId = `phone:${createHash("sha256").update(pubkey).digest("hex")}:${eventId}`

// The parent harness removes these rows only after Android has mirrored the
// terminal revision; deleting them here races the final phone sync.
const sessions = new Database(sessionsPath, { readonly: true })
const ruleQuery = sessions.prepare(`SELECT * FROM automation_rules WHERE id = ?`)
const runQuery = sessions.prepare(`SELECT * FROM automation_runs WHERE rule_id = ? AND trigger_event_id = ?`)
let rule = null
let run = null
const acceptanceDeadline = Date.now() + 300_000
while (Date.now() < acceptanceDeadline) {
	rule = ruleQuery.get(ruleId) ?? null
	run = runQuery.get(ruleId, triggerEventId) ?? null
	if (rule?.revision === 5 && rule.archived_at !== null && run?.status === "observed") break
	await delay(250)
}
sessions.close()

if (!rule || rule.revision !== 5 || rule.archived_at === null) {
	throw new Error("The Android rule create, update, archive, restore, and final archive lifecycle did not reach Core")
}
if (rule.device_pubkey !== pubkey || rule.enabled !== 1 || rule.authority !== "observation") {
	throw new Error("Core did not retain the automation's device scope and authority")
}
if (rule.name !== `Android Clara automation ${ruleId.slice(0, 8)} updated`) {
	throw new Error("Core did not retain the updated automation name")
}
if (
	JSON.stringify(JSON.parse(rule.trigger_json)) !==
	JSON.stringify({ kind: "connectivity", state: "online", networkTypes: ["wifi"] })
) {
	throw new Error("Core did not retain the normalized automation trigger")
}
if (JSON.stringify(JSON.parse(rule.action_json)) !== JSON.stringify({ kind: "record" })) {
	throw new Error("Core did not retain the observation action")
}
if (
	!run ||
	run.device_pubkey !== pubkey ||
	run.trigger_kind !== "connectivity" ||
	run.status !== "observed" ||
	run.completed_at === null
) {
	throw new Error("The authenticated Android event did not produce a terminal Core automation run")
}
const trigger = JSON.parse(run.trigger_payload_json)
if (trigger.state !== "online" || trigger.networkType !== "wifi") {
	throw new Error("Core did not retain the exact phone event payload")
}
console.log(JSON.stringify({ ruleId, eventId, revision: rule.revision, runStatus: run.status }))

function cleanup() {
	const sessions = new Database(sessionsPath)
	sessions.transaction(() => {
		sessions.prepare(`DELETE FROM automation_runs WHERE rule_id = ?`).run(ruleId)
		sessions.prepare(`DELETE FROM automation_local_grants WHERE rule_id = ?`).run(ruleId)
		sessions.prepare(`DELETE FROM automation_event_outbox WHERE event_id = ?`).run(eventId)
		sessions.prepare(`DELETE FROM automation_rules WHERE id = ?`).run(ruleId)
	})()
	sessions.close()
}

function requiredEnv(name, pattern) {
	const value = process.env[name]?.trim() ?? ""
	if (!pattern.test(value)) throw new Error(`${name} is missing or invalid`)
	return value
}

function delay(milliseconds) {
	return new Promise((resolve) => setTimeout(resolve, milliseconds))
}
