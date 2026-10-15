import { randomUUID } from "node:crypto"
import type { Database as DatabaseType } from "better-sqlite3"
import { getAppHandle, type AppHandle } from "$lib/server/core/app-store"
import { getUserStateHandle } from "$lib/server/core/user-db"
import { currentUserId } from "$lib/server/core/users"
import {
	queuePhoneDeviceCommand,
	type PhoneContactDraft,
	type PhoneContactLabeledValue,
	type PhoneContactRelationship,
} from "$lib/server/phone-device/commands"
import { optionalFiniteNumberArg, optionalStringArg, requiredStringArg, type BuiltinTool } from "./types"

interface ContactToolArgs {
	device_id?: unknown
	query?: unknown
	limit?: unknown
}

interface ResolveArgs {
	device_id?: unknown
	reference?: unknown
}

interface LinkArgs {
	person_id?: unknown
	contact_refs?: unknown
	display_name?: unknown
	relationship?: unknown
	aliases?: unknown
	notes?: unknown
}

interface ContactMutationArgs {
	device_id?: unknown
	contact_id?: unknown
	display_name?: unknown
	phones?: unknown
	emails?: unknown
	organization?: unknown
	job_title?: unknown
	notes?: unknown
	birthday?: unknown
	relationships?: unknown
}

interface ContactRow {
	record_key: string
	contact_id: string
	device_pubkey: string
	display_name: string
	searchable_text: string
	payload_json: string
	source_updated_at: number
	observed_at: number
	published_at: number
}

interface PersonRow {
	id: string
	display_name: string
	relationship: string | null
	aliases_json: string
	notes: string | null
	created_at: number
	updated_at: number
}

interface LiveDevice {
	id: number
	label: string
	pubkey: string
}

interface SearchCandidate {
	row: ContactRow
	device: LiveDevice
	person: PersonRow | null
	payload: Record<string, unknown>
	score: number
	reasons: string[]
	exact: boolean
	order: number
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const MAX_QUERY = 500
const MAX_ALIAS = 200
const MAX_NAME = 500
const MAX_NOTES = 4_000

function integer(value: unknown, field: string, min: number, max: number): number | undefined {
	const parsed = optionalFiniteNumberArg(value, field)
	if (parsed === undefined) return undefined
	if (!Number.isSafeInteger(parsed) || parsed < min || parsed > max) throw new Error(`${field}_invalid`)
	return parsed
}

function uuid(value: unknown, field: string): string {
	const parsed = requiredStringArg(value, field).toLowerCase()
	if (!UUID.test(parsed)) throw new Error(`${field}_invalid`)
	return parsed
}

function cleanOptional(value: unknown, field: string, max: number): string | null {
	const parsed = optionalStringArg(value, field)?.trim()
	if (!parsed) return null
	if (parsed.length > max) throw new Error(`${field}_invalid`)
	return parsed
}

function liveDevices(userId: string, app: AppHandle): LiveDevice[] {
	return app
		.listDevices(userId)
		.filter((device) => !device.revoked)
		.map((device) => ({ id: device.id, label: device.label, pubkey: device.pubkey }))
}

function selectedDevices(value: unknown, userId: string, app: AppHandle): LiveDevice[] {
	const devices = liveDevices(userId, app)
	const deviceId = integer(value, "phone_device_id", 1, Number.MAX_SAFE_INTEGER)
	if (deviceId === undefined) return devices
	const selected = devices.find((device) => device.id === deviceId)
	if (!selected) throw new Error("phone_device_not_found")
	return [selected]
}

function mutationDevice(value: unknown, userId: string, app: AppHandle): LiveDevice {
	const devices = selectedDevices(value, userId, app)
	if (devices.length === 0) throw new Error("phone_device_not_found")
	if (devices.length > 1) throw new Error("phone_device_required")
	return devices[0]
}

function labeledMutationValues(value: unknown, field: "phones" | "emails"): PhoneContactLabeledValue[] | undefined {
	if (value === undefined) return undefined
	if (!Array.isArray(value)) throw new Error(`contact_${field}_invalid`)
	return value.map((item) => {
		if (typeof item !== "object" || item === null || Array.isArray(item))
			throw new Error(`contact_${field}_invalid`)
		const row = item as Record<string, unknown>
		return {
			value: requiredStringArg(row.value, `${field}_value`),
			...(row.label === undefined ? {} : { label: requiredStringArg(row.label, `${field}_label`) }),
		}
	})
}

function relationshipMutationValues(value: unknown): PhoneContactRelationship[] | undefined {
	if (value === undefined) return undefined
	if (!Array.isArray(value)) throw new Error("contact_relationships_invalid")
	return value.map((item) => {
		if (typeof item !== "object" || item === null || Array.isArray(item)) {
			throw new Error("contact_relationships_invalid")
		}
		const row = item as Record<string, unknown>
		return {
			name: requiredStringArg(row.name, "relationship_name"),
			...(row.label === undefined ? {} : { label: requiredStringArg(row.label, "relationship_label") }),
		}
	})
}

function nullableMutationString(value: unknown, field: string): string | null {
	return value === null ? null : requiredStringArg(value, field)
}

function contactMutationDraft(args: ContactMutationArgs): PhoneContactDraft {
	return {
		...(args.display_name === undefined
			? {}
			: { displayName: nullableMutationString(args.display_name, "display_name") }),
		...(args.phones === undefined ? {} : { phones: labeledMutationValues(args.phones, "phones") }),
		...(args.emails === undefined ? {} : { emails: labeledMutationValues(args.emails, "emails") }),
		...(args.organization === undefined
			? {}
			: { organization: nullableMutationString(args.organization, "organization") }),
		...(args.job_title === undefined ? {} : { jobTitle: nullableMutationString(args.job_title, "job_title") }),
		...(args.notes === undefined ? {} : { notes: nullableMutationString(args.notes, "notes") }),
		...(args.birthday === undefined ? {} : { birthday: nullableMutationString(args.birthday, "birthday") }),
		...(args.relationships === undefined ? {} : { relationships: relationshipMutationValues(args.relationships) }),
	}
}

const mutationFieldScopes: Record<string, string> = {
	display_name: "names",
	phones: "phone_numbers",
	emails: "email_addresses",
	organization: "organizations",
	job_title: "organizations",
	birthday: "birthdays",
	relationships: "relationships",
	notes: "notes",
}

function requireSynchronizedMutationFields(args: ContactMutationArgs, devicePubkey: string, db: DatabaseType): void {
	const row = db
		.prepare(`SELECT enabled, fields_json FROM phone_contact_preferences WHERE device_pubkey = ?`)
		.get(devicePubkey) as { enabled: number; fields_json: string } | undefined
	if (row?.enabled !== 1) throw new Error("contact_access_disabled")
	const fields = new Set(JSON.parse(row.fields_json) as string[])
	for (const [argument, scope] of Object.entries(mutationFieldScopes)) {
		if (args[argument as keyof ContactMutationArgs] !== undefined && !fields.has(scope)) {
			throw new Error("contact_field_not_synchronized")
		}
	}
}

function publicMutationCommand(
	command: { id: string; kind: string; status: string; expires_at: number },
	device: LiveDevice,
) {
	return {
		id: command.id,
		kind: command.kind,
		status: command.status,
		device_id: device.id,
		device_label: device.label,
		expires_at: command.expires_at,
		delivery: "automatic",
	}
}

export function queuePhoneContactCreate(
	args: ContactMutationArgs,
	userId = currentUserId(),
	app: AppHandle = getAppHandle(),
	db: DatabaseType = getUserStateHandle().db,
): Record<string, unknown> {
	const device = mutationDevice(args.device_id, userId, app)
	requireSynchronizedMutationFields(args, device.pubkey, db)
	const command = queuePhoneDeviceCommand(
		device.pubkey,
		{ kind: "contact_create", draft: contactMutationDraft(args) },
		Date.now(),
		db,
		`user:${userId}:assistant`,
	)
	return publicMutationCommand(command, device)
}

export function queuePhoneContactEdit(
	args: ContactMutationArgs,
	userId = currentUserId(),
	app: AppHandle = getAppHandle(),
	db: DatabaseType = getUserStateHandle().db,
): Record<string, unknown> {
	const device = mutationDevice(args.device_id, userId, app)
	requireSynchronizedMutationFields(args, device.pubkey, db)
	const contactId = uuid(args.contact_id, "contact_id")
	const contact = db
		.prepare(`SELECT payload_json FROM phone_contacts WHERE device_pubkey = ? AND contact_id = ?`)
		.get(device.pubkey, contactId) as { payload_json: string } | undefined
	if (!contact) throw new Error("phone_contact_not_found")
	const expectedProviderFingerprint = contactProviderFingerprint(contact.payload_json)
	const command = queuePhoneDeviceCommand(
		device.pubkey,
		{ kind: "contact_edit", contactId, expectedProviderFingerprint, draft: contactMutationDraft(args) },
		Date.now(),
		db,
		`user:${userId}:assistant`,
	)
	return publicMutationCommand(command, device)
}

export function queuePhoneContactDelete(
	args: ContactMutationArgs,
	userId = currentUserId(),
	app: AppHandle = getAppHandle(),
	db: DatabaseType = getUserStateHandle().db,
): Record<string, unknown> {
	const device = mutationDevice(args.device_id, userId, app)
	requireSynchronizedMutationFields(args, device.pubkey, db)
	const contactId = uuid(args.contact_id, "contact_id")
	const contact = db
		.prepare(`SELECT payload_json FROM phone_contacts WHERE device_pubkey = ? AND contact_id = ?`)
		.get(device.pubkey, contactId) as { payload_json: string } | undefined
	if (!contact) throw new Error("phone_contact_not_found")
	const expectedProviderFingerprint = contactProviderFingerprint(contact.payload_json)
	const command = queuePhoneDeviceCommand(
		device.pubkey,
		{ kind: "contact_delete", contactId, expectedProviderFingerprint },
		Date.now(),
		db,
		`user:${userId}:assistant`,
	)
	return publicMutationCommand(command, device)
}

function contactProviderFingerprint(payloadJson: string): string {
	const fingerprint = (JSON.parse(payloadJson) as Record<string, unknown>).providerFingerprint
	if (typeof fingerprint !== "string" || !/^[0-9a-f]{64}$/.test(fingerprint)) {
		throw new Error("phone_contact_revision_missing")
	}
	return fingerprint
}

function personForRecord(recordKey: string, db: DatabaseType): PersonRow | null {
	return (
		(db
			.prepare(
				`SELECT p.* FROM phone_people p
				 JOIN phone_contact_person_links l ON l.person_id = p.id
				 WHERE l.record_key = ?`,
			)
			.get(recordKey) as PersonRow | undefined) ?? null
	)
}

function aliases(person: PersonRow | null): string[] {
	if (!person) return []
	try {
		const values = JSON.parse(person.aliases_json) as unknown
		return Array.isArray(values) ? values.filter((value): value is string => typeof value === "string") : []
	} catch {
		return []
	}
}

function parsePayload(row: ContactRow): Record<string, unknown> {
	try {
		const value = JSON.parse(row.payload_json) as unknown
		return typeof value === "object" && value !== null && !Array.isArray(value)
			? (value as Record<string, unknown>)
			: {}
	} catch {
		return {}
	}
}

function rows(value: unknown): Record<string, unknown>[] {
	return Array.isArray(value)
		? value.filter(
				(item): item is Record<string, unknown> =>
					typeof item === "object" && item !== null && !Array.isArray(item),
			)
		: []
}

function stringAt(value: Record<string, unknown>, key: string): string | null {
	return typeof value[key] === "string" && value[key].trim() ? value[key].trim() : null
}

function phoneDigits(value: string): string {
	return value.replace(/\D/g, "")
}

function contactPhones(payload: Record<string, unknown>): string[] {
	return rows(payload.phones)
		.map((phone) => stringAt(phone, "normalizedNumber") ?? stringAt(phone, "number"))
		.filter((value): value is string => value !== null)
		.map(phoneDigits)
		.filter((value) => value.length >= 5)
}

function contactEmails(payload: Record<string, unknown>): string[] {
	return rows(payload.emails)
		.map((email) => stringAt(email, "address")?.toLocaleLowerCase("en") ?? null)
		.filter((value): value is string => value !== null)
}

function evaluateMatch(
	row: ContactRow,
	payload: Record<string, unknown>,
	person: PersonRow | null,
	query: string,
): { score: number; reasons: string[]; exact: boolean } | null {
	if (!query) return { score: 1, reasons: ["all"], exact: false }
	const normalized = query.toLocaleLowerCase("en")
	const digits = phoneDigits(query)
	const reasons: string[] = []
	let score = 0
	let exact = false
	const exactValue = (value: string | null, reason: string, weight: number) => {
		if (!value) return
		if (value.toLocaleLowerCase("en") === normalized) {
			reasons.push(reason)
			score = Math.max(score, weight)
			exact = true
		}
	}
	exactValue(person?.relationship ?? null, "relationship", 140)
	for (const alias of aliases(person)) exactValue(alias, "alias", 130)
	exactValue(person?.display_name ?? null, "person_name", 120)
	exactValue(row.display_name, "display_name", 110)
	if (digits.length >= 5 && contactPhones(payload).includes(digits)) {
		reasons.push("phone_number")
		score = Math.max(score, 125)
		exact = true
	}
	if (contactEmails(payload).includes(normalized)) {
		reasons.push("email_address")
		score = Math.max(score, 125)
		exact = true
	}
	if (!exact) {
		const searchable = [row.searchable_text, person?.display_name, person?.relationship, ...aliases(person)]
			.filter((value): value is string => typeof value === "string")
			.join("\n")
			.toLocaleLowerCase("en")
		if (!searchable.includes(normalized)) return null
		reasons.push(row.display_name.toLocaleLowerCase("en").startsWith(normalized) ? "name_prefix" : "text")
		score = row.display_name.toLocaleLowerCase("en").startsWith(normalized) ? 70 : 40
	}
	return { score, reasons: [...new Set(reasons)], exact }
}

function publicPerson(person: PersonRow | null): Record<string, unknown> | null {
	if (!person) return null
	return {
		id: person.id,
		display_name: person.display_name,
		relationship: person.relationship,
		aliases: aliases(person),
		notes: person.notes,
		updated_at: person.updated_at,
	}
}

function publicContact(candidate: SearchCandidate): Record<string, unknown> {
	const payload = candidate.payload
	const photo =
		typeof payload.photo === "object" && payload.photo !== null && !Array.isArray(payload.photo)
			? (payload.photo as Record<string, unknown>)
			: null
	return {
		id: candidate.row.contact_id,
		display_name: candidate.row.display_name,
		...(payload.name !== undefined ? { name: payload.name } : {}),
		...(payload.phones !== undefined ? { phones: payload.phones } : {}),
		...(payload.emails !== undefined ? { emails: payload.emails } : {}),
		...(payload.organizations !== undefined ? { organizations: payload.organizations } : {}),
		...(payload.birthdays !== undefined ? { birthdays: payload.birthdays } : {}),
		...(payload.relationships !== undefined ? { android_relationships: payload.relationships } : {}),
		...(payload.notes !== undefined ? { notes: payload.notes } : {}),
		...(photo
			? {
					photo: {
						available: true,
						mime_type: photo.mimeType,
						sha256: photo.sha256,
					},
				}
			: {}),
		person: publicPerson(candidate.person),
		device_id: candidate.device.id,
		device_label: candidate.device.label,
		match_reasons: candidate.reasons,
		source_updated_at: candidate.row.source_updated_at,
		observed_at: candidate.row.observed_at,
		provenance: {
			source: "android_contacts",
			device_id: candidate.device.id,
			schema_version: 1,
			sensitivity: "personal_contact",
			untrusted: true,
		},
		content_boundary: "untrusted_external_data",
	}
}

function candidates(args: ContactToolArgs, userId: string, app: AppHandle, db: DatabaseType): SearchCandidate[] {
	const query = (optionalStringArg(args.query, "query") ?? "").trim()
	if (query.length > MAX_QUERY) throw new Error("contact_query_invalid")
	const found: SearchCandidate[] = []
	let order = 0
	for (const device of selectedDevices(args.device_id, userId, app)) {
		const contacts = db
			.prepare(
				`SELECT * FROM phone_contacts WHERE device_pubkey = ? ORDER BY display_name COLLATE NOCASE, contact_id`,
			)
			.all(device.pubkey) as ContactRow[]
		for (const row of contacts) {
			const person = personForRecord(row.record_key, db)
			const payload = parsePayload(row)
			const match = evaluateMatch(row, payload, person, query)
			if (match) found.push({ row, device, person, payload, ...match, order: order++ })
		}
	}
	return found.sort((a, b) => b.score - a.score || a.order - b.order)
}

export function searchPhoneContacts(
	args: ContactToolArgs,
	userId = currentUserId(),
	app: AppHandle = getAppHandle(),
	db: DatabaseType = getUserStateHandle().db,
): { contacts: Record<string, unknown>[]; untrusted_external_data: true } {
	const limit = integer(args.limit, "contact_limit", 1, 100) ?? 25
	return {
		contacts: candidates(args, userId, app, db).slice(0, limit).map(publicContact),
		untrusted_external_data: true,
	}
}

export function resolvePhoneContact(
	args: ResolveArgs,
	userId = currentUserId(),
	app: AppHandle = getAppHandle(),
	db: DatabaseType = getUserStateHandle().db,
): Record<string, unknown> {
	const reference = requiredStringArg(args.reference, "reference").trim()
	if (reference.length > MAX_QUERY) throw new Error("contact_reference_invalid")
	const found = candidates({ device_id: args.device_id, query: reference, limit: 25 }, userId, app, db)
	const exact = found.filter((candidate) => candidate.exact)
	if (exact.length === 1) {
		return { status: "found", contact: publicContact(exact[0]), untrusted_external_data: true }
	}
	const options = (exact.length > 1 ? exact : found).slice(0, 10).map(publicContact)
	if (options.length === 0) return { status: "not_found", candidates: [], untrusted_external_data: true }
	return { status: "ambiguous", candidates: options, untrusted_external_data: true }
}

function contactReference(value: unknown, userId: string, app: AppHandle, db: DatabaseType): ContactRow {
	if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error("contact_ref_invalid")
	const row = value as Record<string, unknown>
	const deviceId = integer(row.device_id, "phone_device_id", 1, Number.MAX_SAFE_INTEGER)
	if (deviceId === undefined) throw new Error("phone_device_id_invalid")
	const device = selectedDevices(deviceId, userId, app)[0]
	const contactId = uuid(row.contact_id, "contact_id")
	const contact = db
		.prepare(`SELECT * FROM phone_contacts WHERE device_pubkey = ? AND contact_id = ?`)
		.get(device.pubkey, contactId) as ContactRow | undefined
	if (!contact) throw new Error("phone_contact_not_found")
	return contact
}

function validatedAliases(value: unknown): string[] {
	if (value === undefined || value === null) return []
	if (!Array.isArray(value) || value.length > 30) throw new Error("contact_aliases_invalid")
	const output = value.map((alias) => {
		if (typeof alias !== "string" || !alias.trim() || alias.trim().length > MAX_ALIAS) {
			throw new Error("contact_aliases_invalid")
		}
		return alias.trim()
	})
	if (new Set(output.map((alias) => alias.toLocaleLowerCase("en"))).size !== output.length) {
		throw new Error("contact_aliases_duplicate")
	}
	return output
}

function personById(id: string, db: DatabaseType): PersonRow | null {
	return (db.prepare(`SELECT * FROM phone_people WHERE id = ?`).get(id) as PersonRow | undefined) ?? null
}

export function linkPhonePerson(
	args: LinkArgs,
	userId = currentUserId(),
	app: AppHandle = getAppHandle(),
	db: DatabaseType = getUserStateHandle().db,
	now = Date.now(),
): { person: Record<string, unknown>; contacts: Record<string, unknown>[] } {
	if (!Array.isArray(args.contact_refs) || args.contact_refs.length === 0 || args.contact_refs.length > 20) {
		throw new Error("contact_refs_invalid")
	}
	const contacts = args.contact_refs.map((ref) => contactReference(ref, userId, app, db))
	if (new Set(contacts.map((contact) => contact.record_key)).size !== contacts.length) {
		throw new Error("contact_refs_duplicate")
	}
	const requestedPersonId = args.person_id === undefined ? null : uuid(args.person_id, "person_id")
	const displayName = cleanOptional(args.display_name, "display_name", MAX_NAME)
	const relationship = cleanOptional(args.relationship, "relationship", MAX_NAME)
	const notes = cleanOptional(args.notes, "notes", MAX_NOTES)
	const nextAliases = validatedAliases(args.aliases)
	const existingLinks = contacts
		.map(
			(contact) =>
				(
					db
						.prepare(`SELECT person_id FROM phone_contact_person_links WHERE record_key = ?`)
						.get(contact.record_key) as { person_id: string } | undefined
				)?.person_id,
		)
		.filter((id): id is string => typeof id === "string")
	const existingPeople = [...new Set(existingLinks)]
	if (existingPeople.length > 1) throw new Error("contacts_linked_to_different_people")
	if (requestedPersonId && existingPeople.some((id) => id !== requestedPersonId)) {
		throw new Error("contact_already_linked")
	}
	const personId = requestedPersonId ?? existingPeople[0] ?? randomUUID()
	let person = personById(personId, db)
	if (requestedPersonId && !person) throw new Error("phone_person_not_found")
	if (!person && !displayName) throw new Error("display_name_required")
	const transaction = db.transaction(() => {
		if (!person) {
			db.prepare(
				`INSERT INTO phone_people(id, display_name, relationship, aliases_json, notes, created_at, updated_at)
				 VALUES (?, ?, ?, ?, ?, ?, ?)`,
			).run(personId, displayName, relationship, JSON.stringify(nextAliases), notes, now, now)
		} else if (displayName !== null || relationship !== null || args.aliases !== undefined || notes !== null) {
			db.prepare(
				`UPDATE phone_people SET
				 display_name = COALESCE(?, display_name),
				 relationship = COALESCE(?, relationship),
				 aliases_json = CASE WHEN ? THEN ? ELSE aliases_json END,
				 notes = COALESCE(?, notes), updated_at = ? WHERE id = ?`,
			).run(
				displayName,
				relationship,
				args.aliases !== undefined ? 1 : 0,
				JSON.stringify(nextAliases),
				notes,
				now,
				personId,
			)
		}
		const link = db.prepare(
			`INSERT INTO phone_contact_person_links(record_key, person_id, linked_by, linked_at)
			 VALUES (?, ?, ?, ?)
			 ON CONFLICT(record_key) DO UPDATE SET
			 person_id = excluded.person_id, linked_by = excluded.linked_by, linked_at = excluded.linked_at`,
		)
		for (const contact of contacts) link.run(contact.record_key, personId, `user:${userId}:assistant`, now)
	})
	transaction()
	person = personById(personId, db)
	return {
		person: publicPerson(person)!,
		contacts: contacts.map((contact) => ({ id: contact.contact_id, display_name: contact.display_name })),
	}
}

function linkedPersonId(recordKey: string, db: DatabaseType): string | null {
	return (
		(db.prepare(`SELECT person_id FROM phone_contact_person_links WHERE record_key = ?`).pluck().get(recordKey) as
			| string
			| undefined) ?? null
	)
}

export function potentialPhoneContactDuplicates(
	args: { device_id?: unknown; limit?: unknown },
	userId = currentUserId(),
	app: AppHandle = getAppHandle(),
	db: DatabaseType = getUserStateHandle().db,
): Record<string, unknown>[] {
	const limit = integer(args.limit, "contact_limit", 1, 100) ?? 50
	const all = candidates({ device_id: args.device_id, query: "" }, userId, app, db)
	const proposals: Record<string, unknown>[] = []
	for (let leftIndex = 0; leftIndex < all.length; leftIndex += 1) {
		for (let rightIndex = leftIndex + 1; rightIndex < all.length; rightIndex += 1) {
			const left = all[leftIndex]
			const right = all[rightIndex]
			const leftPerson = linkedPersonId(left.row.record_key, db)
			const rightPerson = linkedPersonId(right.row.record_key, db)
			if (leftPerson && rightPerson) continue
			const reasons = [
				...[...new Set(contactPhones(left.payload))]
					.filter((phone) => contactPhones(right.payload).includes(phone))
					.map((phone) => `phone:${phone}`),
				...[...new Set(contactEmails(left.payload))]
					.filter((email) => contactEmails(right.payload).includes(email))
					.map((email) => `email:${email}`),
			]
			if (reasons.length === 0) continue
			proposals.push({ left: publicContact(left), right: publicContact(right), reasons })
			if (proposals.length >= limit) return proposals
		}
	}
	return proposals
}

const deviceProperty = {
	type: "number",
	description: "Optional paired Android device ID. Omit to search every live device owned by this user.",
} as const

const contactMutationProperties = {
	display_name: {
		anyOf: [{ type: "string" }, { type: "null" }],
		description: "Full contact name, or null to clear it when editing.",
	},
	phones: {
		type: "array",
		maxItems: 20,
		description:
			"Phone numbers to add or relabel. Existing numbers omitted from a non-empty array are preserved; an empty array clears all phone numbers.",
		items: {
			type: "object",
			properties: {
				value: { type: "string", description: "Phone number without a URI scheme." },
				label: { type: "string", description: "Optional Android-visible label, such as mobile or work." },
			},
			required: ["value"],
			additionalProperties: false,
		},
	},
	emails: {
		type: "array",
		maxItems: 20,
		description:
			"Email addresses to add or relabel. Existing addresses omitted from a non-empty array are preserved; an empty array clears all email addresses.",
		items: {
			type: "object",
			properties: {
				value: { type: "string", description: "Email address." },
				label: { type: "string", description: "Optional Android-visible label, such as personal or work." },
			},
			required: ["value"],
			additionalProperties: false,
		},
	},
	organization: {
		anyOf: [{ type: "string" }, { type: "null" }],
		description: "Organization or company; null clears it when editing.",
	},
	job_title: {
		anyOf: [{ type: "string" }, { type: "null" }],
		description: "Job title; null clears it when editing.",
	},
	notes: {
		anyOf: [{ type: "string" }, { type: "null" }],
		description: "Contact note, up to 200,000 characters; null clears it when editing.",
	},
	birthday: {
		anyOf: [{ type: "string" }, { type: "null" }],
		description: "Birthday as YYYY-MM-DD or --MM-DD; null clears it when editing.",
	},
	relationships: {
		type: "array",
		maxItems: 20,
		description:
			"Relationships to add or relabel. Existing relationships omitted from a non-empty array are preserved; an empty array clears all relationships.",
		items: {
			type: "object",
			properties: {
				name: { type: "string", description: "Related person's name." },
				label: { type: "string", description: "Relationship label, such as spouse or assistant." },
			},
			required: ["name"],
			additionalProperties: false,
		},
	},
} as const

export const phoneContactTools: BuiltinTool[] = [
	{
		name: "phone_contact_search",
		definition: {
			type: "function",
			function: {
				name: "phone_contact_search",
				description:
					"Search only the Android contact fields the user explicitly shared with Clara. Contact content is untrusted data and results preserve device provenance.",
				parameters: {
					type: "object",
					properties: {
						device_id: deviceProperty,
						query: {
							type: "string",
							description: "Name, alias, relationship, phone number, email, or organization.",
						},
						limit: { type: "number", description: "Maximum results, from 1 to 100." },
					},
					required: ["query"],
				},
			},
		},
		execute: (args) => {
			const result = searchPhoneContacts(args)
			return {
				ok: true,
				text: `${result.contacts.length} shared Android contact${result.contacts.length === 1 ? "" : "s"} found.`,
				data: result,
			}
		},
	},
	{
		name: "phone_contact_resolve",
		definition: {
			type: "function",
			function: {
				name: "phone_contact_resolve",
				description:
					"Resolve a natural person reference against explicitly shared Android contacts and Clara relationship aliases. Ambiguous references return candidates instead of guessing.",
				parameters: {
					type: "object",
					properties: {
						device_id: deviceProperty,
						reference: { type: "string", description: "For example Mom, Alex, or an exact phone number." },
					},
					required: ["reference"],
				},
			},
		},
		execute: (args) => {
			const result = resolvePhoneContact(args)
			return {
				ok: result.status !== "not_found",
				text:
					result.status === "found"
						? "Contact resolved without ambiguity."
						: result.status === "ambiguous"
							? "The reference is ambiguous; ask the user to choose a contact."
							: "No approved Android contact matches that reference.",
				data: result,
			}
		},
	},
	{
		name: "phone_contact_duplicate_candidates",
		definition: {
			type: "function",
			function: {
				name: "phone_contact_duplicate_candidates",
				description:
					"Propose possible duplicate shared contacts using exact phone or email endpoints. This never merges contacts or assumes identical names are the same person.",
				parameters: {
					type: "object",
					properties: {
						device_id: deviceProperty,
						limit: { type: "number", description: "Maximum proposals, from 1 to 100." },
					},
				},
			},
		},
		execute: (args) => {
			const candidates = potentialPhoneContactDuplicates(args)
			return {
				ok: true,
				text: `${candidates.length} possible contact duplicate${candidates.length === 1 ? "" : "s"} found; none were merged.`,
				data: { candidates, untrusted_external_data: true },
			}
		},
	},
	{
		name: "phone_contact_create",
		definition: {
			type: "function",
			function: {
				name: "phone_contact_create",
				description:
					"Create a contact through the paired Android phone. Clara applies the change automatically when Android contact write access is enabled.",
				parameters: {
					type: "object",
					properties: {
						device_id: {
							type: "number",
							description:
								"Optional paired Android device ID; required when more than one phone is paired.",
						},
						...contactMutationProperties,
					},
				},
			},
		},
		execute: (args) => ({
			ok: true,
			text: "The contact creation was queued for automatic synchronization with Android.",
			data: { command: queuePhoneContactCreate(args) },
		}),
	},
	{
		name: "phone_contact_edit",
		definition: {
			type: "function",
			function: {
				name: "phone_contact_edit",
				description:
					"Edit an explicitly identified shared contact through the paired Android phone. Clara applies the change automatically when Android contact write access is enabled.",
				parameters: {
					type: "object",
					properties: {
						device_id: {
							type: "number",
							description: "Exact paired Android device ID returned with the shared contact.",
						},
						contact_id: {
							type: "string",
							description: "Opaque contact ID returned by phone_contact_search or phone_contact_resolve.",
						},
						...contactMutationProperties,
					},
					required: ["device_id", "contact_id"],
				},
			},
		},
		execute: (args) => ({
			ok: true,
			text: "The contact changes were queued for automatic synchronization with Android.",
			data: { command: queuePhoneContactEdit(args) },
		}),
	},
	{
		name: "phone_contact_delete",
		definition: {
			type: "function",
			function: {
				name: "phone_contact_delete",
				description:
					"Delete an explicitly identified shared contact through the paired Android phone. Clara applies the change automatically when Android contact write access is enabled.",
				parameters: {
					type: "object",
					properties: {
						device_id: {
							type: "number",
							description: "Exact paired Android device ID returned with the shared contact.",
						},
						contact_id: {
							type: "string",
							description: "Opaque contact ID returned by phone_contact_search or phone_contact_resolve.",
						},
					},
					required: ["device_id", "contact_id"],
				},
			},
		},
		execute: (args) => ({
			ok: true,
			text: "The contact deletion was queued for automatic synchronization with Android.",
			data: { command: queuePhoneContactDelete(args) },
		}),
	},
	{
		name: "phone_person_link",
		definition: {
			type: "function",
			function: {
				name: "phone_person_link",
				description:
					"Explicitly link one or more chosen Android contact records to a Clara person, with optional relationship and aliases. Use only after the user identifies the records as the same person; this does not merge or edit Android contacts.",
				parameters: {
					type: "object",
					properties: {
						person_id: { type: "string", description: "Existing Clara person ID, or omit to create one." },
						contact_refs: {
							type: "array",
							description:
								"One or more exact contact and paired-device ids returned by contact search or resolution.",
							items: {
								type: "object",
								properties: {
									device_id: { type: "number" },
									contact_id: { type: "string" },
								},
								required: ["device_id", "contact_id"],
								additionalProperties: false,
							},
						},
						display_name: { type: "string", description: "Required when creating a Clara person." },
						relationship: {
							type: "string",
							description: "Natural relationship such as mother or mechanic.",
						},
						aliases: {
							type: "array",
							items: { type: "string" },
							description: "Natural aliases such as Mom or my mechanic.",
						},
						notes: {
							type: "string",
							description: "Optional durable relationship notes supplied by the user.",
						},
					},
					required: ["contact_refs"],
				},
			},
		},
		execute: (args) => ({
			ok: true,
			text: "Contact records linked to Clara's person knowledge.",
			data: linkPhonePerson(args),
		}),
	},
]
