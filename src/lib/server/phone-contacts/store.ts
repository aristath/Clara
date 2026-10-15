import { createHash, randomUUID } from "node:crypto"
import { existsSync, readdirSync } from "node:fs"
import { join } from "node:path"
import { currentUserId, userDataDir, sanitizeUserId } from "../core/users"
import { contactFiles, devicePath, bookPath, recordPath, ContactStorageError, type ContactFiles } from "./files"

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

export interface PersonRow {
	id: string
	display_name: string
	relationship: string | null
	aliases_json: string
	notes: string | null
	created_at: number
	updated_at: number
}
export interface PersonLink {
	record_key: string
	person_id: string
	linked_by: string
	linked_at: number
}
export interface ScanRow {
	device_pubkey: string
	scan_id: string
	status: "active" | "abandoned" | "complete"
	started_at: number
	completed_at: number | null
}
export interface BatchRow {
	device_pubkey: string
	scan_id: string
	batch_index: number
	digest: string
	contact_count: number
	received_at: number
}
interface PreferencesRow {
	device_pubkey: string
	enabled: number
	collection_mode: PhoneContactCollectionMode
	fields_json: string
	updated_at: number
	last_scan_at: number | null
}
export interface ContactHead {
	device_pubkey: string
	generation: string
	published_at: number | null
	revokeRequestedAt?: number
}
export type ContactMetadata = Omit<StoredPhoneContact, "payload_json"> & {
	scan_id?: string
	_match: Record<string, unknown>
	_id: string
}
const scanGeneration = (id: string) => `scan:${id}`
const scanPath = (device: string, id: string) => recordPath(`${devicePath(device)}/scans`, id) + "/meta.json"
const batchPath = (device: string, id: string, index: number) =>
	`${recordPath(`${devicePath(device)}/scans`, id)}/batches/${String(index).padStart(7, "0")}/meta.json`
const contactPath = (device: string, generation: string, id: string) =>
	recordPath(`${bookPath(device, generation)}/contacts`, id)
export const contactOrder = (
	a: { display_name: string; contact_id: string },
	b: { display_name: string; contact_id: string },
) =>
	Buffer.compare(
		Buffer.from(a.display_name.replace(/[A-Z]/g, (value) => value.toLowerCase())),
		Buffer.from(b.display_name.replace(/[A-Z]/g, (value) => value.toLowerCase())),
	) || Buffer.compare(Buffer.from(a.contact_id), Buffer.from(b.contact_id))

export class PhoneContactStore {
	readonly files: ContactFiles
	readonly userId: string
	constructor(root: string, legacy?: string, userId = currentUserId()) {
		this.files = contactFiles(root, legacy)
		this.userId = userId
	}
	atomic<T>(fn: () => T) {
		return this.files.atomic(fn)
	}
	head(device: string): ContactHead | null {
		return this.files.read(`${devicePath(device)}/head.json`, true)
	}
	ensureDevice(device: string): ContactHead {
		const head = this.head(device)
		if (head) return head
		const next = { device_pubkey: device, generation: "initial", published_at: null }
		this.files.write(`${devicePath(device)}/head.json`, next)
		this.files.write(`${bookPath(device, next.generation)}/inventory.json`, { schemaVersion: 1, count: 0 })
		return next
	}
	preferences(device: string): PreferencesRow | null {
		return this.files.read(`${devicePath(device)}/preferences.json`, true)
	}
	savePreferences(row: PreferencesRow) {
		this.files.write(`${devicePath(row.device_pubkey)}/preferences.json`, row)
	}
	scans(device: string): ScanRow[] {
		return this.files
			.metadata(`${devicePath(device)}/scans`)
			.filter((row) => typeof row.status === "string") as unknown as ScanRow[]
	}
	scan(device: string, id: string): ScanRow | null {
		return this.files.read(scanPath(device, id), true)
	}
	saveScan(row: ScanRow) {
		this.files.write(scanPath(row.device_pubkey, row.scan_id), row)
	}
	batches(device: string, id: string): BatchRow[] {
		return (
			this.files.metadata(`${recordPath(`${devicePath(device)}/scans`, id)}/batches`) as unknown as BatchRow[]
		).sort((a, b) => a.batch_index - b.batch_index)
	}
	batch(device: string, id: string, index: number): BatchRow | null {
		return this.files.read(batchPath(device, id, index), true)
	}
	saveBatch(row: BatchRow) {
		this.files.write(batchPath(row.device_pubkey, row.scan_id, row.batch_index), row)
	}
	clearBatches(device: string, id: string) {
		for (const row of this.batches(device, id)) this.files.remove(batchPath(device, id, row.batch_index))
	}
	bookMetadata(device: string, generation: string): ContactMetadata[] {
		const inventory = this.files.read<{ count: number }>(`${bookPath(device, generation)}/inventory.json`)!
		const rows = this.files.metadata(`${bookPath(device, generation)}/contacts`) as unknown as ContactMetadata[]
		if (!Number.isSafeInteger(inventory.count) || inventory.count < 0 || rows.length !== inventory.count)
			throw new ContactStorageError("Contact book inventory is incomplete; recovery must restore it")
		return rows
	}

	metadata(device: string): ContactMetadata[] {
		const head = this.head(device)
		return head
			? this.bookMetadata(device, head.generation)
					.map((row) => ({ ...row, published_at: row.published_at ?? head.published_at! }))
					.sort(contactOrder)
			: []
	}
	bookContact(
		device: string,
		generation: string,
		id: string,
		publishedAt: number | null = null,
	): StoredPhoneContact | null {
		const path = contactPath(device, generation, id),
			row = this.files.read<ContactMetadata>(path + "/meta.json", true)
		if (!row) return null
		const body = this.files.read<{ payload_json: string }>(path + "/body.json")!
		return {
			record_key: row.record_key,
			device_pubkey: row.device_pubkey,
			contact_id: row.contact_id,
			display_name: row.display_name,
			searchable_text: row.searchable_text,
			source_updated_at: row.source_updated_at,
			observed_at: row.observed_at,
			published_at: row.published_at ?? publishedAt!,
			payload_json: body.payload_json,
		}
	}
	contact(device: string, id: string) {
		const head = this.head(device)
		return head ? this.bookContact(device, head.generation, id, head.published_at) : null
	}
	saveContact(
		device: string,
		generation: string,
		row: Omit<StoredPhoneContact, "published_at"> & { published_at: number | null },
		scanId?: string,
	) {
		const existing = this.files.read(contactPath(device, generation, row.contact_id) + "/meta.json", true)
		if (!existing) {
			const path = `${bookPath(device, generation)}/inventory.json`,
				inventory = this.files.read<{ count: number }>(path)!
			this.files.write(path, { ...inventory, count: inventory.count + 1 })
		}
		const { payload_json, ...values } = row,
			payload = JSON.parse(payload_json) as Record<string, unknown>,
			path = contactPath(device, generation, row.contact_id)
		const match = {
			phones: Array.isArray(payload.phones) ? payload.phones : [],
			emails: Array.isArray(payload.emails) ? payload.emails : [],
		}
		this.files.write(path + "/body.json", { payload_json })
		this.files.write(path + "/meta.json", {
			...values,
			_id: row.contact_id,
			_match: match,
			...(scanId ? { scan_id: scanId } : {}),
		})
	}
	removeContact(device: string, generation: string, id: string) {
		const path = contactPath(device, generation, id)
		if (this.files.read(path + "/meta.json", true)) {
			const inventoryPath = `${bookPath(device, generation)}/inventory.json`,
				inventory = this.files.read<{ count: number }>(inventoryPath)!
			this.files.write(inventoryPath, { ...inventory, count: inventory.count - 1 })
		}
		this.files.remove(path + "/body.json")
		this.files.remove(path + "/meta.json")
		this.files.remove(recordPath("links", `${device}:${id}`) + "/meta.json")
	}
	person(id: string): PersonRow | null {
		return this.files.read(recordPath("people", id) + "/meta.json", true)
	}
	link(recordKey: string): PersonLink | null {
		return this.files.read(recordPath("links", recordKey) + "/meta.json", true)
	}
	savePerson(row: PersonRow) {
		this.files.write(recordPath("people", row.id) + "/meta.json", row)
	}
	saveLink(row: PersonLink) {
		this.files.write(recordPath("links", row.record_key) + "/meta.json", row)
	}
	heads(): ContactHead[] {
		this.files.ensure()
		return readdirSync(join(this.files.root, "devices"), { withFileTypes: true })
			.map((entry) => {
				if (!entry.isDirectory() || !/^[a-f0-9]{64}$/.test(entry.name))
					throw new Error("Invalid contact device directory")
				try {
					return this.files.read<ContactHead>(`devices/${entry.name}/head.json`)
				} catch (error) {
					console.warn("Contact device recovery deferred", entry.name, error)
					return null
				}
			})
			.filter((row): row is ContactHead => row !== null)
	}
	abandon(device: string) {
		for (const scan of this.scans(device))
			if (scan.status === "active") {
				this.clearBatches(device, scan.scan_id)
				this.saveScan({ ...scan, status: "abandoned" })
				this.files.cleanupBook(bookPath(device, scanGeneration(scan.scan_id)))
			}
	}
}
const stores = new Map<string, PhoneContactStore>()
let testStore: PhoneContactStore | null = null
export function __setPhoneContactStoreForTests(store: PhoneContactStore | null) {
	testStore = store
}
export function createPhoneContactStore(root: string, legacy?: string, userId = currentUserId()) {
	return new PhoneContactStore(root, legacy, userId)
}
export function getPhoneContactStore(userId = currentUserId()): PhoneContactStore {
	const user = sanitizeUserId(userId)
	if (testStore?.userId === user) return testStore
	let store = stores.get(user)
	if (!store) {
		const dir = userDataDir(user)
		store = new PhoneContactStore(
			join(dir, "phone-contacts"),
			existsSync(join(dir, ".state.sqlite"))
				? join(dir, ".state.sqlite")
				: existsSync(join(dir, ".sessions.sqlite"))
					? join(dir, ".sessions.sqlite")
					: undefined,
			user,
		)
		stores.set(user, store)
	}
	return store
}
export function readPhoneContactPreferences(
	device: string,
	store = getPhoneContactStore(),
): PhoneContactPreferences | null {
	const row = store.preferences(deviceKey(device))
	return row
		? {
				device_pubkey: row.device_pubkey,
				enabled: row.enabled === 1,
				collection_mode: row.collection_mode,
				fields: JSON.parse(row.fields_json) as PhoneContactField[],
				updated_at: row.updated_at,
				last_scan_at: row.last_scan_at,
			}
		: null
}
function configuredFields(value: unknown): PhoneContactField[] {
	if (!Array.isArray(value)) throw new Error("contact_fields_invalid")
	const fields = value.map((field) => {
		if (typeof field !== "string" || !PHONE_CONTACT_FIELDS.includes(field as PhoneContactField))
			throw new Error("contact_fields_invalid")
		return field as PhoneContactField
	})
	if (new Set(fields).size !== fields.length) throw new Error("contact_fields_duplicate")
	return fields.sort()
}
export function configurePhoneContacts(
	payload: Record<string, unknown>,
	devicePubkey: string,
	now = Date.now(),
	store = getPhoneContactStore(),
): PhoneContactPreferences {
	const device = deviceKey(devicePubkey),
		enabled = boolean(payload.enabled, "enabled"),
		mode = payload.mode
	if (mode !== "all" && mode !== "selected") throw new Error("contact_mode_invalid")
	const fields = configuredFields(payload.fields)
	timestamp(now, "configured_at")
	return store.atomic(() => {
		const current = readPhoneContactPreferences(device, store)
		if (current && current.updated_at > now) return current
		const head = store.ensureDevice(device),
			changed =
				current !== null &&
				(current.enabled !== enabled ||
					current.collection_mode !== mode ||
					JSON.stringify(current.fields) !== JSON.stringify(fields))
		if (changed) {
			store.abandon(device)
			for (const scan of store.scans(device)) {
				const generation = scanGeneration(scan.scan_id)
				if (generation !== head.generation) store.files.cleanupBook(bookPath(device, generation))
			}
		}
		// Disabling retains the existing snapshot; reducing an enabled field scope removes revoked fields.
		if (enabled && (!current || !current.enabled || current.fields.some((field) => !fields.includes(field)))) {
			for (const meta of store.bookMetadata(device, head.generation)) {
				const row = store.bookContact(device, head.generation, meta.contact_id, head.published_at)!,
					data = JSON.parse(row.payload_json) as Record<string, unknown>
				for (const [field, property] of Object.entries(SCOPED_PROPERTIES))
					if (!fields.includes(field as PhoneContactField)) delete data[property]
				store.saveContact(device, head.generation, {
					...row,
					payload_json: JSON.stringify(data),
					searchable_text: searchableText(data),
				})
			}
		}
		store.savePreferences({
			device_pubkey: device,
			enabled: enabled ? 1 : 0,
			collection_mode: mode,
			fields_json: JSON.stringify(fields),
			updated_at: now,
			last_scan_at: current?.last_scan_at ?? null,
		})
		return readPhoneContactPreferences(device, store)!
	})
}
export function beginPhoneContactScan(
	payload: Record<string, unknown>,
	devicePubkey: string,
	now = Date.now(),
	store = getPhoneContactStore(),
): { scanId: string; resumed: boolean } {
	const device = deviceKey(devicePubkey),
		scanId = uuid(payload.scanId, "contact_scan_id_invalid")
	timestamp(now, "scan_started_at")
	return store.atomic(() => {
		if (!readPhoneContactPreferences(device, store)?.enabled) throw new Error("contact_access_disabled")
		const existing = store.scan(device, scanId)
		if (existing) {
			if (existing.status !== "active") throw new Error("contact_scan_closed")
			return { scanId, resumed: true }
		}
		store.abandon(device)
		store.saveScan({
			device_pubkey: device,
			scan_id: scanId,
			status: "active",
			started_at: now,
			completed_at: null,
		})
		store.files.write(bookPath(device, scanGeneration(scanId)) + "/inventory.json", { schemaVersion: 1, count: 0 })
		return { scanId, resumed: false }
	})
}
export function upsertPhoneContactBatch(
	payload: Record<string, unknown>,
	devicePubkey: string,
	now = Date.now(),
	store = getPhoneContactStore(),
): { accepted: number; duplicate: boolean } {
	const device = deviceKey(devicePubkey),
		scanId = uuid(payload.scanId, "contact_scan_id_invalid"),
		batchIndex = integer(payload.batchIndex, "batch_index", 0, 1000000)
	if (batchIndex === null) throw new Error("contact_batch_index_invalid")
	timestamp(now, "batch_received_at")
	return store.atomic(() => {
		const prefs = readPhoneContactPreferences(device, store)
		if (!prefs?.enabled) throw new Error("contact_access_disabled")
		if (store.scan(device, scanId)?.status !== "active") throw new Error("contact_scan_not_active")
		const contacts = array(payload.contacts, "batch", MAX_CONTACTS_PER_BATCH).map((row) =>
			normalizeContact(row, new Set(prefs.fields)),
		)
		if (new Set(contacts.map((row) => row.id)).size !== contacts.length) throw new Error("contact_id_duplicate")
		const encoded = JSON.stringify(contacts)
		if (Buffer.byteLength(encoded, "utf8") > MAX_BATCH_PAYLOAD_BYTES) throw new Error("contact_batch_too_large")
		const digest = createHash("sha256").update(encoded).digest("hex"),
			previous = store.batch(device, scanId, batchIndex)
		if (previous) {
			if (previous.digest !== digest || previous.contact_count !== contacts.length)
				throw new Error("contact_batch_conflict")
			return { accepted: previous.contact_count, duplicate: true }
		}
		for (const contact of contacts) {
			const id = contact.id as string
			if (store.bookContact(device, scanGeneration(scanId), id)) throw new Error("contact_id_duplicate")
			store.saveContact(
				device,
				scanGeneration(scanId),
				{
					record_key: `${device}:${id}`,
					device_pubkey: device,
					contact_id: id,
					display_name: contact.displayName as string,
					searchable_text: searchableText(contact),
					payload_json: JSON.stringify(contact),
					source_updated_at: contact.sourceUpdatedAt as number,
					observed_at: contact.observedAt as number,
					published_at: null,
				},
				scanId,
			)
		}
		store.saveBatch({
			device_pubkey: device,
			scan_id: scanId,
			batch_index: batchIndex,
			digest,
			contact_count: contacts.length,
			received_at: now,
		})
		return { accepted: contacts.length, duplicate: false }
	})
}
export function finishPhoneContactScan(
	payload: Record<string, unknown>,
	devicePubkey: string,
	now = Date.now(),
	store = getPhoneContactStore(),
): { published: number; removed: number } {
	const device = deviceKey(devicePubkey),
		scanId = uuid(payload.scanId, "contact_scan_id_invalid"),
		batchCount = integer(payload.batchCount, "batch_count", 0, 1000000),
		contactCount = integer(payload.contactCount, "contact_count", 0, 10000000)
	if (batchCount === null || contactCount === null) throw new Error("contact_scan_counts_invalid")
	timestamp(now, "scan_completed_at")
	return store.atomic(() => {
		const prefs = store.preferences(device)
		if (prefs?.enabled !== 1) throw new Error("contact_access_disabled")
		const scan = store.scan(device, scanId)
		if (scan?.status !== "active") throw new Error("contact_scan_not_active")
		const batches = store.batches(device, scanId),
			staged = store.bookMetadata(device, scanGeneration(scanId))
		if (
			batches.length !== batchCount ||
			!batches.every((row, i) => row.batch_index === i) ||
			batches.reduce((sum, row) => sum + row.contact_count, 0) !== contactCount ||
			staged.length !== contactCount
		)
			throw new Error("contact_scan_incomplete")
		for (const row of staged) {
			const contact = store.bookContact(device, scanGeneration(scanId), row.contact_id)!
			normalizeContact(
				JSON.parse(contact.payload_json) as unknown,
				new Set(JSON.parse(prefs.fields_json) as PhoneContactField[]),
			)
		}
		const head = store.head(device)!,
			ids = new Set(staged.map((row) => row.contact_id)),
			missing = store.bookMetadata(device, head.generation).filter((row) => !ids.has(row.contact_id))
		for (const row of missing) store.files.remove(recordPath("links", row.record_key) + "/meta.json")
		store.files.write(`${devicePath(device)}/head.json`, {
			...head,
			generation: scanGeneration(scanId),
			published_at: now,
		})
		store.savePreferences({ ...prefs, last_scan_at: now, updated_at: Math.max(prefs.updated_at, now) })
		store.saveScan({ ...scan, status: "complete", completed_at: now })
		store.clearBatches(device, scanId)
		store.files.cleanupBook(bookPath(device, head.generation))
		return { published: contactCount, removed: missing.length }
	})
}
export function applyPhoneContactChanges(
	payload: Record<string, unknown>,
	devicePubkey: string,
	now = Date.now(),
	store = getPhoneContactStore(),
): { upserted: number; removed: number } {
	const device = deviceKey(devicePubkey)
	timestamp(now, "changes_received_at")
	return store.atomic(() => {
		const prefs = readPhoneContactPreferences(device, store)
		if (!prefs?.enabled) throw new Error("contact_access_disabled")
		const expectedFingerprint = (value: unknown, nullable = false): string | null => {
			if (nullable && value === null) return null
			if (typeof value !== "string" || !SHA256.test(value))
				throw new Error("contact_expected_fingerprint_invalid")
			return value
		}
		const upserts = array(payload.upserts, "upserts", MAX_CONTACTS_PER_BATCH).map((value) => {
			const row = object(value, "contact_change_invalid")
			if (Object.keys(row).some((key) => key !== "contact" && key !== "expectedProviderFingerprint"))
				throw new Error("contact_change_invalid")
			return {
				contact: normalizeContact(row.contact, new Set(prefs.fields)),
				expectedProviderFingerprint: expectedFingerprint(row.expectedProviderFingerprint, true),
			}
		})
		const removals = array(payload.removals, "removals", MAX_CONTACTS_PER_BATCH).map((value) => {
			const row = object(value, "contact_change_invalid")
			if (Object.keys(row).some((key) => key !== "id" && key !== "expectedProviderFingerprint"))
				throw new Error("contact_change_invalid")
			return {
				id: uuid(row.id, "contact_id_invalid"),
				expectedProviderFingerprint: expectedFingerprint(row.expectedProviderFingerprint)!,
			}
		})
		const upsertIds = upserts.map((row) => row.contact.id as string),
			removeIds = removals.map((row) => row.id)
		if (new Set(upsertIds).size !== upserts.length || new Set(removeIds).size !== removals.length)
			throw new Error("contact_id_duplicate")
		if (removeIds.some((id) => upsertIds.includes(id))) throw new Error("contact_change_conflict")
		if (Buffer.byteLength(JSON.stringify({ upserts, removals }), "utf8") > MAX_BATCH_PAYLOAD_BYTES)
			throw new Error("contact_batch_too_large")
		const fingerprint = (id: string) => {
			const row = store.contact(device, id)
			if (!row) return null
			const value = (JSON.parse(row.payload_json) as Record<string, unknown>).providerFingerprint
			return typeof value === "string" && SHA256.test(value) ? value : null
		}
		for (const row of upserts)
			if (fingerprint(row.contact.id as string) !== row.expectedProviderFingerprint)
				throw new Error("contact_change_conflict")
		for (const row of removals)
			if (fingerprint(row.id) !== row.expectedProviderFingerprint) throw new Error("contact_change_conflict")
		const head = store.head(device)!
		for (const { contact } of upserts) {
			const id = contact.id as string
			store.saveContact(device, head.generation, {
				record_key: `${device}:${id}`,
				contact_id: id,
				device_pubkey: device,
				display_name: contact.displayName as string,
				searchable_text: searchableText(contact),
				payload_json: JSON.stringify(contact),
				source_updated_at: contact.sourceUpdatedAt as number,
				observed_at: contact.observedAt as number,
				published_at: now,
			})
		}
		for (const row of removals) store.removeContact(device, head.generation, row.id)
		const raw = store.preferences(device)!
		store.savePreferences({ ...raw, last_scan_at: now, updated_at: Math.max(raw.updated_at, now) })
		return { upserted: upserts.length, removed: removals.length }
	})
}
export function listPhoneContacts(devicePubkey: string, store = getPhoneContactStore()): StoredPhoneContact[] {
	return store.metadata(deviceKey(devicePubkey)).map((row) => store.contact(devicePubkey, row.contact_id)!)
}
export function purgePhoneContactsForDevice(
	devicePubkey: string,
	store = getPhoneContactStore(),
): { contacts: number; preferences: number } {
	const device = deviceKey(devicePubkey)
	return store.atomic(() => {
		const head = store.head(device)
		if (!head) return { contacts: 0, preferences: 0 }
		const rows = store.metadata(device),
			prefs = store.preferences(device)
		for (const row of store.files.metadata("links"))
			if (typeof row.record_key === "string" && row.record_key.startsWith(device + ":"))
				store.files.remove(recordPath("links", row.record_key) + "/meta.json")
		store.files.remove(`${devicePath(device)}/preferences.json`)
		for (const scan of store.scans(device)) {
			store.clearBatches(device, scan.scan_id)
			store.files.remove(scanPath(device, scan.scan_id))
		}
		const books = join(store.files.root, devicePath(device), "books")
		for (const entry of readdirSync(books, { withFileTypes: true })) {
			if (!entry.isDirectory() || !/^[a-f0-9]{64}$/.test(entry.name))
				throw new Error("Invalid contact book inventory")
			store.files.cleanupBook(`${devicePath(device)}/books/${entry.name}`)
		}
		const generation = randomUUID()
		store.files.write(`${devicePath(device)}/head.json`, { device_pubkey: device, generation, published_at: null })
		store.files.write(`${bookPath(device, generation)}/inventory.json`, { schemaVersion: 1, count: 0 })
		return { contacts: rows.length, preferences: prefs ? 1 : 0 }
	})
}
