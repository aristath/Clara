import { createHash } from "node:crypto"
import type { Database as DatabaseType } from "better-sqlite3"
import { getUserStateHandle } from "$lib/server/core/user-db"

export const PHONE_CONTACT_FIELDS = [
	"names",
	"phone_numbers",
	"email_addresses",
	"organizations",
	"birthdays",
	"photos",
	"relationships",
	"notes",
] as const

export type PhoneContactField = (typeof PHONE_CONTACT_FIELDS)[number]
export type PhoneContactCollectionMode = "all" | "selected"

export interface StoredPhoneContact {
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

export interface PhoneContactPreferences {
	device_pubkey: string
	enabled: boolean
	collection_mode: PhoneContactCollectionMode
	fields: PhoneContactField[]
	updated_at: number
	last_scan_at: number | null
}

const DEVICE_KEY = /^[A-Za-z0-9_+/=-]{16,256}$/
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const SHA256 = /^[0-9a-f]{64}$/
const MAX_CONTACTS_PER_BATCH = 100
const MAX_CONTACT_PAYLOAD_BYTES = 1024 * 1024
const MAX_BATCH_PAYLOAD_BYTES = 2 * 1024 * 1024
const MAX_PHOTO_BYTES = 128 * 1024
const MAX_PROVIDER_TEXT = 200_000
const MAX_PROVIDER_VALUES = 10_000
const SCOPED_PROPERTIES: Record<PhoneContactField, string> = {
	names: "name",
	phone_numbers: "phones",
	email_addresses: "emails",
	organizations: "organizations",
	birthdays: "birthdays",
	photos: "photo",
	relationships: "relationships",
	notes: "notes",
}
const BASE_PROPERTIES = new Set([
	"id",
	"schemaVersion",
	"providerFingerprint",
	"displayName",
	"sourceUpdatedAt",
	"observedAt",
])
const ALL_PROPERTIES = new Set([...BASE_PROPERTIES, ...Object.values(SCOPED_PROPERTIES)])

function object(value: unknown, error: string): Record<string, unknown> {
	if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error(error)
	return value as Record<string, unknown>
}

function deviceKey(value: string): string {
	if (!DEVICE_KEY.test(value)) throw new Error("device_identity_invalid")
	return value
}

function uuid(value: unknown, error: string): string {
	if (typeof value !== "string" || !UUID.test(value)) throw new Error(error)
	return value.toLowerCase()
}

function bounded(value: unknown, field: string, max: number, required = false): string | null {
	if (value === null || value === undefined || value === "") {
		if (required) throw new Error(`contact_${field}_required`)
		return null
	}
	if (typeof value !== "string") throw new Error(`contact_${field}_invalid`)
	const clean = value.trim()
	if ((!clean && required) || clean.length > max) throw new Error(`contact_${field}_invalid`)
	return clean || null
}

function timestamp(value: unknown, field: string, allowZero = false): number {
	if (typeof value !== "number" || !Number.isSafeInteger(value) || (allowZero ? value < 0 : value <= 0)) {
		throw new Error(`contact_${field}_invalid`)
	}
	return value
}

function boolean(value: unknown, field: string): boolean {
	if (typeof value !== "boolean") throw new Error(`contact_${field}_invalid`)
	return value
}

function optionalBoolean(value: unknown, field: string): boolean | undefined {
	return value === undefined ? undefined : boolean(value, field)
}

function integer(value: unknown, field: string, min: number, max: number): number | null {
	if (value === undefined || value === null) return null
	if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min || value > max) {
		throw new Error(`contact_${field}_invalid`)
	}
	return value
}

function array(value: unknown, field: string, max: number): unknown[] {
	if (!Array.isArray(value) || value.length > max) throw new Error(`contact_${field}_invalid`)
	return value
}

function normalizeName(value: unknown): Record<string, unknown> {
	const row = object(value, "contact_name_invalid")
	const output: Record<string, unknown> = {}
	for (const key of ["prefix", "given", "middle", "family", "suffix", "phonetic"] as const) {
		const clean = bounded(row[key], `name_${key}`, MAX_PROVIDER_TEXT)
		if (clean) output[key] = clean
	}
	return output
}

function normalizePhones(value: unknown): Record<string, unknown>[] {
	return array(value, "phones", MAX_PROVIDER_VALUES).map((item) => {
		const row = object(item, "contact_phone_invalid")
		const number = bounded(row.number, "phone_number", MAX_PROVIDER_TEXT, true)!
		const normalized = bounded(row.normalizedNumber, "phone_normalized", MAX_PROVIDER_TEXT)
		const label = bounded(row.label, "phone_label", MAX_PROVIDER_TEXT)
		const type = integer(row.type, "phone_type", 0, 10_000)
		const result: Record<string, unknown> = { number }
		if (normalized) result.normalizedNumber = normalized
		if (label) result.label = label
		if (type !== null) result.type = type
		const primary = optionalBoolean(row.isPrimary, "phone_primary")
		if (primary !== undefined) result.isPrimary = primary
		return result
	})
}

function normalizeEmails(value: unknown): Record<string, unknown>[] {
	return array(value, "emails", MAX_PROVIDER_VALUES).map((item) => {
		const row = object(item, "contact_email_invalid")
		const address = bounded(row.address, "email_address", MAX_PROVIDER_TEXT, true)!
		const label = bounded(row.label, "email_label", MAX_PROVIDER_TEXT)
		const type = integer(row.type, "email_type", 0, 10_000)
		const result: Record<string, unknown> = { address }
		if (label) result.label = label
		if (type !== null) result.type = type
		const primary = optionalBoolean(row.isPrimary, "email_primary")
		if (primary !== undefined) result.isPrimary = primary
		return result
	})
}

function normalizeOrganizations(value: unknown): Record<string, unknown>[] {
	return array(value, "organizations", MAX_PROVIDER_VALUES).map((item) => {
		const row = object(item, "contact_organization_invalid")
		const result: Record<string, unknown> = {}
		for (const key of ["company", "title", "department", "label"] as const) {
			const clean = bounded(row[key], `organization_${key}`, MAX_PROVIDER_TEXT)
			if (clean) result[key] = clean
		}
		if (Object.keys(result).length === 0) throw new Error("contact_organization_empty")
		return result
	})
}

function normalizeBirthdays(value: unknown): Record<string, unknown>[] {
	return array(value, "birthdays", MAX_PROVIDER_VALUES).map((item) => {
		const row = object(item, "contact_birthday_invalid")
		const date = bounded(row.date, "birthday_date", 10, true)!
		if (!/^(?:\d{4}-|--)(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01])$/.test(date)) {
			throw new Error("contact_birthday_date_invalid")
		}
		const label = bounded(row.label, "birthday_label", MAX_PROVIDER_TEXT)
		return label ? { date, label } : { date }
	})
}

function normalizeRelationships(value: unknown): Record<string, unknown>[] {
	return array(value, "relationships", MAX_PROVIDER_VALUES).map((item) => {
		const row = object(item, "contact_relationship_invalid")
		const name = bounded(row.name, "relationship_name", MAX_PROVIDER_TEXT, true)!
		const label = bounded(row.label, "relationship_label", MAX_PROVIDER_TEXT)
		const type = integer(row.type, "relationship_type", 0, 10_000)
		const result: Record<string, unknown> = { name }
		if (label) result.label = label
		if (type !== null) result.type = type
		return result
	})
}

function normalizeNotes(value: unknown): string | null {
	if (value === null || value === undefined || value === "") return null
	if (typeof value !== "string" || value.length > 200_000) throw new Error("contact_notes_invalid")
	return value
}

function normalizePhoto(value: unknown): Record<string, unknown> {
	const row = object(value, "contact_photo_invalid")
	const mimeType = bounded(row.mimeType, "photo_mime_type", 100, true)!
	if (!new Set(["image/jpeg", "image/png", "image/webp"]).has(mimeType)) {
		throw new Error("contact_photo_mime_type_invalid")
	}
	const digest = bounded(row.sha256, "photo_digest", 64, true)!.toLowerCase()
	if (!SHA256.test(digest)) throw new Error("contact_photo_digest_invalid")
	const dataBase64 = bounded(row.dataBase64, "photo_data", MAX_PHOTO_BYTES * 2, true)!
	if (!/^[A-Za-z0-9+/]*={0,2}$/.test(dataBase64)) throw new Error("contact_photo_data_invalid")
	const bytes = Buffer.from(dataBase64, "base64")
	if (bytes.length === 0 || bytes.length > MAX_PHOTO_BYTES) throw new Error("contact_photo_data_invalid")
	if (createHash("sha256").update(bytes).digest("hex") !== digest) throw new Error("contact_photo_digest_invalid")
	return { mimeType, sha256: digest, dataBase64 }
}

function normalizeContact(value: unknown, approved: Set<PhoneContactField>): Record<string, unknown> {
	const row = object(value, "contact_invalid")
	for (const key of Object.keys(row)) {
		if (!ALL_PROPERTIES.has(key)) throw new Error("contact_field_unknown")
	}
	for (const [scope, property] of Object.entries(SCOPED_PROPERTIES) as [PhoneContactField, string][]) {
		if (property in row && !approved.has(scope)) throw new Error("contact_field_not_approved")
	}
	const schemaVersion = integer(row.schemaVersion, "schema_version", 1, 1)
	if (schemaVersion !== 1) throw new Error("contact_schema_version_invalid")
	const result: Record<string, unknown> = {
		id: uuid(row.id, "contact_id_invalid"),
		schemaVersion,
		providerFingerprint: bounded(row.providerFingerprint, "provider_fingerprint", 64, true)?.toLowerCase(),
		displayName: bounded(row.displayName, "display_name", MAX_PROVIDER_TEXT, true),
		sourceUpdatedAt: timestamp(row.sourceUpdatedAt, "source_updated_at", true),
		observedAt: timestamp(row.observedAt, "observed_at"),
	}
	if (!SHA256.test(result.providerFingerprint as string)) throw new Error("contact_provider_fingerprint_invalid")
	if (row.name !== undefined) result.name = normalizeName(row.name)
	if (row.phones !== undefined) result.phones = normalizePhones(row.phones)
	if (row.emails !== undefined) result.emails = normalizeEmails(row.emails)
	if (row.organizations !== undefined) result.organizations = normalizeOrganizations(row.organizations)
	if (row.birthdays !== undefined) result.birthdays = normalizeBirthdays(row.birthdays)
	if (row.photo !== undefined) result.photo = normalizePhoto(row.photo)
	if (row.relationships !== undefined) result.relationships = normalizeRelationships(row.relationships)
	if (row.notes !== undefined) result.notes = normalizeNotes(row.notes)
	const encoded = JSON.stringify(result)
	if (Buffer.byteLength(encoded, "utf8") > MAX_CONTACT_PAYLOAD_BYTES) throw new Error("contact_payload_too_large")
	return result
}

function searchableText(contact: Record<string, unknown>): string {
	const values = new Set<string>()
	const collect = (value: unknown) => {
		if (typeof value === "string" && value.trim()) values.add(value.trim())
		else if (Array.isArray(value)) value.forEach(collect)
		else if (typeof value === "object" && value !== null) Object.values(value).forEach(collect)
	}
	collect(contact.displayName)
	for (const field of ["name", "phones", "emails", "organizations", "birthdays", "relationships", "notes"]) {
		collect(contact[field])
	}
	return [...values].join("\n").slice(0, 48_000)
}

function readPreferences(devicePubkey: string, db: DatabaseType): PhoneContactPreferences | null {
	const row = db
		.prepare(`SELECT * FROM phone_contact_preferences WHERE device_pubkey = ?`)
		.get(deviceKey(devicePubkey)) as
		| {
				device_pubkey: string
				enabled: number
				collection_mode: PhoneContactCollectionMode
				fields_json: string
				updated_at: number
				last_scan_at: number | null
		  }
		| undefined
	if (!row) return null
	return {
		device_pubkey: row.device_pubkey,
		enabled: row.enabled === 1,
		collection_mode: row.collection_mode,
		fields: JSON.parse(row.fields_json) as PhoneContactField[],
		updated_at: row.updated_at,
		last_scan_at: row.last_scan_at,
	}
}

function configuredFields(value: unknown): PhoneContactField[] {
	if (!Array.isArray(value)) throw new Error("contact_fields_invalid")
	const allowed = new Set<string>(PHONE_CONTACT_FIELDS)
	const fields = value.map((field) => {
		if (typeof field !== "string" || !allowed.has(field)) throw new Error("contact_fields_invalid")
		return field as PhoneContactField
	})
	if (new Set(fields).size !== fields.length) throw new Error("contact_fields_duplicate")
	return fields.sort()
}

export function configurePhoneContacts(
	payload: Record<string, unknown>,
	devicePubkey: string,
	now = Date.now(),
	db: DatabaseType = getUserStateHandle().db,
): PhoneContactPreferences {
	const device = deviceKey(devicePubkey)
	const enabled = boolean(payload.enabled, "enabled")
	const mode = payload.mode
	if (mode !== "all" && mode !== "selected") throw new Error("contact_mode_invalid")
	const fields = configuredFields(payload.fields)
	timestamp(now, "configured_at")
	const fieldsJson = JSON.stringify(fields)
	const current = readPreferences(device, db)
	if (current && current.updated_at > now) return current
	const changed =
		current !== null &&
		(current.enabled !== enabled ||
			current.collection_mode !== mode ||
			JSON.stringify(current.fields) !== fieldsJson)
	const transaction = db.transaction(() => {
		if (changed) {
			const active = db
				.prepare(`SELECT scan_id FROM phone_contact_scans WHERE device_pubkey = ? AND status = 'active'`)
				.all(device) as { scan_id: string }[]
			for (const scan of active) {
				db.prepare(`DELETE FROM phone_contact_stage WHERE device_pubkey = ? AND scan_id = ?`).run(
					device,
					scan.scan_id,
				)
				db.prepare(`DELETE FROM phone_contact_scan_batches WHERE device_pubkey = ? AND scan_id = ?`).run(
					device,
					scan.scan_id,
				)
			}
			db.prepare(
				`UPDATE phone_contact_scans SET status = 'abandoned' WHERE device_pubkey = ? AND status = 'active'`,
			).run(device)
		}
		db.prepare(
			`INSERT INTO phone_contact_preferences(device_pubkey, enabled, collection_mode, fields_json, updated_at, last_scan_at)
			 VALUES (?, ?, ?, ?, ?, NULL)
			 ON CONFLICT(device_pubkey) DO UPDATE SET
			   enabled = excluded.enabled,
			   collection_mode = excluded.collection_mode,
			   fields_json = excluded.fields_json,
			   updated_at = excluded.updated_at`,
		).run(device, enabled ? 1 : 0, mode, fieldsJson, now)
	})
	transaction()
	return readPreferences(device, db)!
}

export function beginPhoneContactScan(
	payload: Record<string, unknown>,
	devicePubkey: string,
	now = Date.now(),
	db: DatabaseType = getUserStateHandle().db,
): { scanId: string; resumed: boolean } {
	const device = deviceKey(devicePubkey)
	const scanId = uuid(payload.scanId, "contact_scan_id_invalid")
	timestamp(now, "scan_started_at")
	const preferences = readPreferences(device, db)
	if (!preferences?.enabled) throw new Error("contact_access_disabled")
	const existing = db
		.prepare(`SELECT status FROM phone_contact_scans WHERE device_pubkey = ? AND scan_id = ?`)
		.get(device, scanId) as { status: string } | undefined
	if (existing) {
		if (existing.status !== "active") throw new Error("contact_scan_closed")
		return { scanId, resumed: true }
	}
	const transaction = db.transaction(() => {
		const abandoned = db
			.prepare(`SELECT scan_id FROM phone_contact_scans WHERE device_pubkey = ? AND status = 'active'`)
			.all(device) as { scan_id: string }[]
		for (const row of abandoned) {
			db.prepare(`DELETE FROM phone_contact_stage WHERE device_pubkey = ? AND scan_id = ?`).run(
				device,
				row.scan_id,
			)
			db.prepare(`DELETE FROM phone_contact_scan_batches WHERE device_pubkey = ? AND scan_id = ?`).run(
				device,
				row.scan_id,
			)
		}
		db.prepare(
			`UPDATE phone_contact_scans SET status = 'abandoned' WHERE device_pubkey = ? AND status = 'active'`,
		).run(device)
		db.prepare(
			`INSERT INTO phone_contact_scans(device_pubkey, scan_id, status, started_at, completed_at)
			 VALUES (?, ?, 'active', ?, NULL)`,
		).run(device, scanId, now)
	})
	transaction()
	return { scanId, resumed: false }
}

export function upsertPhoneContactBatch(
	payload: Record<string, unknown>,
	devicePubkey: string,
	now = Date.now(),
	db: DatabaseType = getUserStateHandle().db,
): { accepted: number; duplicate: boolean } {
	const device = deviceKey(devicePubkey)
	const scanId = uuid(payload.scanId, "contact_scan_id_invalid")
	const batchIndex = integer(payload.batchIndex, "batch_index", 0, 1_000_000)
	if (batchIndex === null) throw new Error("contact_batch_index_invalid")
	timestamp(now, "batch_received_at")
	const preferences = readPreferences(device, db)
	if (!preferences?.enabled) throw new Error("contact_access_disabled")
	const scan = db
		.prepare(`SELECT status FROM phone_contact_scans WHERE device_pubkey = ? AND scan_id = ?`)
		.get(device, scanId) as { status: string } | undefined
	if (scan?.status !== "active") throw new Error("contact_scan_not_active")
	const contacts = array(payload.contacts, "batch", MAX_CONTACTS_PER_BATCH).map((contact) =>
		normalizeContact(contact, new Set(preferences.fields)),
	)
	if (new Set(contacts.map((contact) => contact.id)).size !== contacts.length) {
		throw new Error("contact_id_duplicate")
	}
	const encoded = JSON.stringify(contacts)
	if (Buffer.byteLength(encoded, "utf8") > MAX_BATCH_PAYLOAD_BYTES) throw new Error("contact_batch_too_large")
	const digest = createHash("sha256").update(encoded).digest("hex")
	const previous = db
		.prepare(
			`SELECT digest, contact_count FROM phone_contact_scan_batches
			 WHERE device_pubkey = ? AND scan_id = ? AND batch_index = ?`,
		)
		.get(device, scanId, batchIndex) as { digest: string; contact_count: number } | undefined
	if (previous) {
		if (previous.digest !== digest || previous.contact_count !== contacts.length)
			throw new Error("contact_batch_conflict")
		return { accepted: previous.contact_count, duplicate: true }
	}
	const transaction = db.transaction(() => {
		const insert = db.prepare(
			`INSERT INTO phone_contact_stage
			 (device_pubkey, scan_id, contact_id, display_name, searchable_text, payload_json, source_updated_at, observed_at)
			 VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
		)
		for (const contact of contacts) {
			try {
				insert.run(
					device,
					scanId,
					contact.id,
					contact.displayName,
					searchableText(contact),
					JSON.stringify(contact),
					contact.sourceUpdatedAt,
					contact.observedAt,
				)
			} catch (error) {
				if (error instanceof Error && error.message.includes("UNIQUE constraint failed")) {
					throw new Error("contact_id_duplicate", { cause: error })
				}
				throw error
			}
		}
		db.prepare(
			`INSERT INTO phone_contact_scan_batches
			 (device_pubkey, scan_id, batch_index, digest, contact_count, received_at)
			 VALUES (?, ?, ?, ?, ?, ?)`,
		).run(device, scanId, batchIndex, digest, contacts.length, now)
	})
	transaction()
	return { accepted: contacts.length, duplicate: false }
}

export function finishPhoneContactScan(
	payload: Record<string, unknown>,
	devicePubkey: string,
	now = Date.now(),
	db: DatabaseType = getUserStateHandle().db,
): { published: number; removed: number } {
	const device = deviceKey(devicePubkey)
	const scanId = uuid(payload.scanId, "contact_scan_id_invalid")
	const batchCount = integer(payload.batchCount, "batch_count", 0, 1_000_000)
	const contactCount = integer(payload.contactCount, "contact_count", 0, 10_000_000)
	if (batchCount === null || contactCount === null) throw new Error("contact_scan_counts_invalid")
	timestamp(now, "scan_completed_at")
	const preferences = readPreferences(device, db)
	if (!preferences?.enabled) throw new Error("contact_access_disabled")
	const scan = db
		.prepare(`SELECT status FROM phone_contact_scans WHERE device_pubkey = ? AND scan_id = ?`)
		.get(device, scanId) as { status: string } | undefined
	if (scan?.status !== "active") throw new Error("contact_scan_not_active")
	const batches = db
		.prepare(
			`SELECT batch_index, contact_count FROM phone_contact_scan_batches
			 WHERE device_pubkey = ? AND scan_id = ? ORDER BY batch_index`,
		)
		.all(device, scanId) as { batch_index: number; contact_count: number }[]
	const staged = db
		.prepare(`SELECT COUNT(*) FROM phone_contact_stage WHERE device_pubkey = ? AND scan_id = ?`)
		.pluck()
		.get(device, scanId) as number
	const complete =
		batches.length === batchCount &&
		batches.every((batch, index) => batch.batch_index === index) &&
		batches.reduce((sum, batch) => sum + batch.contact_count, 0) === contactCount &&
		staged === contactCount
	if (!complete) throw new Error("contact_scan_incomplete")
	const removed = db
		.prepare(
			`SELECT COUNT(*) FROM phone_contacts AS contact
			 WHERE contact.device_pubkey = ?
			   AND NOT EXISTS (
			    SELECT 1 FROM phone_contact_stage AS staged
			    WHERE staged.device_pubkey = ? AND staged.scan_id = ?
			      AND staged.contact_id = contact.contact_id
			   )`,
		)
		.pluck()
		.get(device, device, scanId) as number
	const transaction = db.transaction(() => {
		db.prepare(
			`INSERT INTO phone_contacts
			 (record_key, contact_id, device_pubkey, display_name, searchable_text, payload_json,
			  source_updated_at, observed_at, published_at)
			 SELECT ? || ':' || contact_id, contact_id, device_pubkey, display_name, searchable_text,
			        payload_json, source_updated_at, observed_at, ?
			 FROM phone_contact_stage WHERE device_pubkey = ? AND scan_id = ?
			 ON CONFLICT(device_pubkey, contact_id) DO UPDATE SET
			  display_name = excluded.display_name,
			  searchable_text = excluded.searchable_text,
			  payload_json = excluded.payload_json,
			  source_updated_at = excluded.source_updated_at,
			  observed_at = excluded.observed_at,
			  published_at = excluded.published_at`,
		).run(device, now, device, scanId)
		db.prepare(
			`DELETE FROM phone_contacts AS contact
			 WHERE contact.device_pubkey = ?
			   AND NOT EXISTS (
			    SELECT 1 FROM phone_contact_stage AS staged
			    WHERE staged.device_pubkey = ? AND staged.scan_id = ?
			      AND staged.contact_id = contact.contact_id
			   )`,
		).run(device, device, scanId)
		db.prepare(
			`UPDATE phone_contact_preferences SET last_scan_at = ?, updated_at = MAX(updated_at, ?)
			 WHERE device_pubkey = ?`,
		).run(now, now, device)
		db.prepare(
			`UPDATE phone_contact_scans SET status = 'complete', completed_at = ?
			 WHERE device_pubkey = ? AND scan_id = ?`,
		).run(now, device, scanId)
		db.prepare(`DELETE FROM phone_contact_stage WHERE device_pubkey = ? AND scan_id = ?`).run(device, scanId)
		db.prepare(`DELETE FROM phone_contact_scan_batches WHERE device_pubkey = ? AND scan_id = ?`).run(device, scanId)
	})
	transaction()
	return { published: contactCount, removed }
}

/**
 * Apply one bounded incremental provider delta directly to the authoritative
 * server copy. Pipe write idempotency is handled by the edge before this
 * function is called, so no second phone-contact journal is required here.
 */
export function applyPhoneContactChanges(
	payload: Record<string, unknown>,
	devicePubkey: string,
	now = Date.now(),
	db: DatabaseType = getUserStateHandle().db,
): { upserted: number; removed: number } {
	const device = deviceKey(devicePubkey)
	timestamp(now, "changes_received_at")
	const preferences = readPreferences(device, db)
	if (!preferences?.enabled) throw new Error("contact_access_disabled")
	const expectedFingerprint = (value: unknown, nullable = false): string | null => {
		if (nullable && value === null) return null
		if (typeof value !== "string" || !SHA256.test(value)) throw new Error("contact_expected_fingerprint_invalid")
		return value
	}
	const upserts = array(payload.upserts, "upserts", MAX_CONTACTS_PER_BATCH).map((value) => {
		const row = object(value, "contact_change_invalid")
		if (Object.keys(row).some((key) => key !== "contact" && key !== "expectedProviderFingerprint")) {
			throw new Error("contact_change_invalid")
		}
		return {
			contact: normalizeContact(row.contact, new Set(preferences.fields)),
			expectedProviderFingerprint: expectedFingerprint(row.expectedProviderFingerprint, true),
		}
	})
	const removals = array(payload.removals, "removals", MAX_CONTACTS_PER_BATCH).map((value) => {
		const row = object(value, "contact_change_invalid")
		if (Object.keys(row).some((key) => key !== "id" && key !== "expectedProviderFingerprint")) {
			throw new Error("contact_change_invalid")
		}
		return {
			id: uuid(row.id, "contact_id_invalid"),
			expectedProviderFingerprint: expectedFingerprint(row.expectedProviderFingerprint)!,
		}
	})
	const upsertIds = upserts.map(({ contact }) => contact.id as string)
	const removalIds = removals.map(({ id }) => id)
	if (new Set(upsertIds).size !== upsertIds.length || new Set(removalIds).size !== removalIds.length) {
		throw new Error("contact_id_duplicate")
	}
	if (removalIds.some((id) => upsertIds.includes(id))) throw new Error("contact_change_conflict")
	const encoded = JSON.stringify({ upserts, removals })
	if (Buffer.byteLength(encoded, "utf8") > MAX_BATCH_PAYLOAD_BYTES) throw new Error("contact_batch_too_large")

	const transaction = db.transaction(() => {
		const currentFingerprint = (id: string): string | null => {
			const current = db
				.prepare(`SELECT payload_json FROM phone_contacts WHERE device_pubkey = ? AND contact_id = ?`)
				.get(device, id) as { payload_json: string } | undefined
			if (!current) return null
			const fingerprint = (JSON.parse(current.payload_json) as Record<string, unknown>).providerFingerprint
			return typeof fingerprint === "string" && SHA256.test(fingerprint) ? fingerprint : null
		}
		for (const { contact, expectedProviderFingerprint } of upserts) {
			if (currentFingerprint(contact.id as string) !== expectedProviderFingerprint)
				throw new Error("contact_change_conflict")
		}
		for (const { id, expectedProviderFingerprint } of removals) {
			if (currentFingerprint(id) !== expectedProviderFingerprint) throw new Error("contact_change_conflict")
		}
		const upsert = db.prepare(
			`INSERT INTO phone_contacts
			 (record_key, contact_id, device_pubkey, display_name, searchable_text, payload_json,
			  source_updated_at, observed_at, published_at)
			 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
			 ON CONFLICT(device_pubkey, contact_id) DO UPDATE SET
			   display_name = excluded.display_name,
			   searchable_text = excluded.searchable_text,
			   payload_json = excluded.payload_json,
			   source_updated_at = excluded.source_updated_at,
			   observed_at = excluded.observed_at,
			   published_at = excluded.published_at`,
		)
		for (const { contact } of upserts) {
			upsert.run(
				`${device}:${contact.id as string}`,
				contact.id,
				device,
				contact.displayName,
				searchableText(contact),
				JSON.stringify(contact),
				contact.sourceUpdatedAt,
				contact.observedAt,
				now,
			)
		}
		const remove = db.prepare(`DELETE FROM phone_contacts WHERE device_pubkey = ? AND contact_id = ?`)
		let removed = 0
		for (const { id } of removals) removed += remove.run(device, id).changes
		db.prepare(
			`UPDATE phone_contact_preferences SET last_scan_at = ?, updated_at = MAX(updated_at, ?)
			 WHERE device_pubkey = ?`,
		).run(now, now, device)
		return removed
	})
	return { upserted: upserts.length, removed: transaction() }
}

export function listPhoneContacts(
	devicePubkey: string,
	db: DatabaseType = getUserStateHandle().db,
): StoredPhoneContact[] {
	return db
		.prepare(
			`SELECT * FROM phone_contacts WHERE device_pubkey = ?
			 ORDER BY display_name COLLATE NOCASE, contact_id`,
		)
		.all(deviceKey(devicePubkey)) as StoredPhoneContact[]
}

export function purgePhoneContactsForDevice(
	devicePubkey: string,
	db: DatabaseType = getUserStateHandle().db,
): { contacts: number; preferences: number } {
	const device = deviceKey(devicePubkey)
	const transaction = db.transaction(() => {
		const contacts = db.prepare(`DELETE FROM phone_contacts WHERE device_pubkey = ?`).run(device).changes
		const preferences = db
			.prepare(`DELETE FROM phone_contact_preferences WHERE device_pubkey = ?`)
			.run(device).changes
		db.prepare(`DELETE FROM phone_contact_stage WHERE device_pubkey = ?`).run(device)
		db.prepare(`DELETE FROM phone_contact_scan_batches WHERE device_pubkey = ?`).run(device)
		db.prepare(`DELETE FROM phone_contact_scans WHERE device_pubkey = ?`).run(device)
		return { contacts, preferences }
	})
	return transaction()
}
