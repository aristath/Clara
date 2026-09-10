#!/usr/bin/env node

import Database from "better-sqlite3"
import { randomUUID } from "node:crypto"
import { homedir } from "node:os"
import { join } from "node:path"

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const label = requiredEnv("CLARA_CONTACT_DEVICE_LABEL", /^[^\r\n]{1,200}$/)
const user = requiredEnv("CLARA_CONTACT_USER", /^[a-zA-Z0-9_-]+$/)
const sentinel = requiredEnv("CLARA_CONTACT_SENTINEL", /^[a-zA-Z0-9 ._-]{1,200}$/)
const createdDisplayName = `Clara automatic ${sentinel}`
const startedAt = Number(requiredEnv("CLARA_CONTACT_STARTED_AT", /^[0-9]+$/))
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
if (!pubkey) throw new Error("The live Contacts phone did not pair in time")

const sessions = new Database(join(claraDir, "users", user, ".sessions.sqlite"))
const commandId = randomUUID()
const now = Date.now()
sessions
	.prepare(
		`INSERT INTO phone_device_commands
		 (id, device_pubkey, kind, payload_json, status, requested_by, confirmation_policy,
		  created_at, expires_at, completed_at, result_json)
			 VALUES (?, ?, 'contact_create', ?, 'pending_execution', 'live_acceptance', 'preauthorized', ?, ?, NULL, NULL)`,
	)
	.run(
		commandId,
		pubkey,
		JSON.stringify({
			display_name: createdDisplayName,
			phones: [{ value: "+15550190228", label: "mobile" }],
			emails: [{ value: "reviewed-contact@example.com", label: "work" }],
			organization: "Clara Live Acceptance",
			job_title: "Automatic synchronization",
			notes: "Created by the Clara live acceptance test.",
			birthday: "--12-10",
			relationships: [{ name: "Clara", label: "assistant" }],
		}),
		now,
		now + 10 * 60_000,
	)

const contactQuery = sessions.prepare(
	`SELECT contact_id, payload_json FROM phone_contacts
	 WHERE device_pubkey = ? AND display_name = ? LIMIT 1`,
)
const preferenceQuery = sessions.prepare(
	`SELECT enabled, collection_mode, fields_json FROM phone_contact_preferences WHERE device_pubkey = ?`,
)
const commandQuery = sessions.prepare(
	`SELECT status, completed_by, result_json FROM phone_device_commands WHERE id = ? AND device_pubkey = ?`,
)
const createdContactQuery = sessions.prepare(
	`SELECT contact_id, payload_json FROM phone_contacts
	 WHERE device_pubkey = ? AND display_name = ? LIMIT 1`,
)
const acceptanceDeadline = Date.now() + 240_000
let contact = null
let preferences = null
let command = null
let createdContact = null
while (Date.now() < acceptanceDeadline) {
	contact = contactQuery.get(pubkey, sentinel) ?? null
	preferences = preferenceQuery.get(pubkey) ?? null
	command = commandQuery.get(commandId, pubkey) ?? null
	createdContact = createdContactQuery.get(pubkey, createdDisplayName) ?? null
	if (contact && createdContact && preferences?.enabled === 1 && command?.status === "executed") break
	await delay(250)
}
sessions.close()

if (!contact) throw new Error("The scoped Android contact did not reach Clara Core")
const payload = JSON.parse(contact.payload_json)
if (contact.contact_id !== payload.id || !UUID.test(contact.contact_id))
	throw new Error("Core did not retain the opaque contact id")
if (contact.payload_json.includes("content://")) throw new Error("An Android provider URI escaped the phone")
if (payload.displayName !== sentinel) throw new Error("The synchronized contact name changed")
if (!payload.phones?.some((phone) => phone.normalizedNumber === "+15550190227"))
	throw new Error("The approved phone field is missing")
if (!payload.emails?.some((email) => email.address === "clara-live-contact@example.com"))
	throw new Error("The approved email field is missing")
if (
	!payload.organizations?.some(
		(organization) =>
			organization.company === "Clara Live Acceptance" && organization.title === "Disposable contact",
	)
) {
	throw new Error("The approved organization fields are missing")
}
if (!payload.birthdays?.some((birthday) => birthday.date === "--12-10"))
	throw new Error("The approved birthday field is missing")
if (!payload.relationships?.some((relationship) => relationship.name === "Clara"))
	throw new Error("The approved relationship field is missing")

if (preferences?.collection_mode !== "all") throw new Error("Core did not retain the full-address-book consent mode")
const fields = JSON.parse(preferences.fields_json)
for (const field of [
	"names",
	"phone_numbers",
	"email_addresses",
	"organizations",
	"birthdays",
	"photos",
	"relationships",
	"notes",
]) {
	if (!fields.includes(field)) throw new Error(`Core did not retain the ${field} consent scope`)
}

if (command?.status !== "executed" || command.completed_by !== "android_device") {
	throw new Error(`The automatic contact command ended as ${command?.status ?? "missing"}`)
}
const result = JSON.parse(command.result_json ?? "{}")
if (result.message !== "Contact synchronized with Android") {
	throw new Error(`Unexpected contact command result: ${command.result_json ?? "missing"}`)
}
if (!createdContact) throw new Error("The automatically created Android contact did not return to Clara Core")
const createdPayload = JSON.parse(createdContact.payload_json)
if (createdPayload.notes !== "Created by the Clara live acceptance test.") {
	throw new Error("The automatically created contact note did not synchronize")
}

console.log(
	JSON.stringify({
		contactId: contact.contact_id,
		displayName: payload.displayName,
		commandId,
		commandStatus: command.status,
	}),
)

function requiredEnv(name, pattern) {
	const value = process.env[name]?.trim() ?? ""
	if (!pattern.test(value)) throw new Error(`${name} is missing or invalid`)
	return value
}

function delay(milliseconds) {
	return new Promise((resolve) => setTimeout(resolve, milliseconds))
}
