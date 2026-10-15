import Database from "better-sqlite3"
import { copyFileSync, existsSync, lstatSync, mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { isDeepStrictEqual } from "node:util"
import { assertRealDirectory, writeAtomicFile } from "../files/atomic.ts"
import { digest, envelope, readJson, writeCopies, type RecordCopy } from "../files/records.ts"
import { devicePath, bookPath, recordPath } from "./files.ts"
type Row = Record<string, unknown>
export const CONTACT_TABLES = [
	"phone_contact_preferences",
	"phone_contact_scans",
	"phone_contact_scan_batches",
	"phone_contact_stage",
	"phone_contacts",
	"phone_people",
	"phone_contact_person_links",
] as const
export type ContactSource = Record<(typeof CONTACT_TABLES)[number], Row[]>
function json(value: unknown, label: string): unknown {
	if (typeof value !== "string") throw new Error(`Missing ${label}`)
	return JSON.parse(value) as unknown
}
function object(value: unknown, label: string): Row {
	const result = json(value, label)
	if (!result || typeof result !== "object" || Array.isArray(result)) throw new Error(`Invalid ${label}`)
	return result as Row
}
/** Originals are copied before SQLite opens a private, consistent database/WAL snapshot. */
export function readContactMigrationSource(directory: string): { rows: ContactSource; warnings: string[] } {
	assertRealDirectory(directory)
	if (!existsSync(join(directory, ".state.sqlite"))) {
		if (
			[".state.sqlite-wal", ".state.sqlite-shm", ".sessions.sqlite"].some((name) =>
				existsSync(join(directory, name)),
			) ||
			readdirSync(directory).some((name) => name !== "phone-contacts")
		)
			throw new Error(
				"Existing user data has no state database; verify source availability before contact migration",
			)
		return {
			rows: Object.fromEntries(CONTACT_TABLES.map((name) => [name, []])) as unknown as ContactSource,
			warnings: [],
		}
	}
	const temporary = mkdtempSync(join(tmpdir(), "clara-contact-migration-"))
	let db: InstanceType<typeof Database> | undefined
	try {
		const names = [".state.sqlite", ".state.sqlite-wal", ".state.sqlite-shm"],
			signature = (name: string) => {
				const stat = lstatSync(join(directory, name), { throwIfNoEntry: false })
				if (!stat) return null
				if (!stat.isFile() || stat.isSymbolicLink()) throw new Error("Contact sources must be regular files")
				return `${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`
			},
			before = names.map(signature)
		for (let i = 0; i < names.length; i++)
			if (before[i]) copyFileSync(join(directory, names[i]), join(temporary, names[i]))
		if (names.some((name, i) => signature(name) !== before[i]))
			throw new Error("Contact source changed during snapshot; stop writers and retry")
		db = new Database(join(temporary, ".state.sqlite"), { readonly: true, fileMustExist: true })
		db.pragma("query_only=ON")
		const sql = db
		return sql.transaction(() => {
			const present = CONTACT_TABLES.filter((name) =>
				sql.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name),
			)
			if (present.length && present.length !== CONTACT_TABLES.length)
				throw new Error("Incomplete contact source schema; preserve and reconcile the missing tables")
			const rows = Object.fromEntries(
				CONTACT_TABLES.map((name) => [
					name,
					sql.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name)
						? sql
								.prepare(
									`SELECT * FROM ${name} ORDER BY ${name === "phone_people" ? "id" : name === "phone_contact_person_links" ? "record_key" : name === "phone_contacts" ? "device_pubkey,contact_id" : name === "phone_contact_stage" ? "device_pubkey,scan_id,contact_id" : name === "phone_contact_scans" ? "device_pubkey,scan_id" : name === "phone_contact_scan_batches" ? "device_pubkey,scan_id,batch_index" : "device_pubkey"}`,
								)
								.all()
						: [],
				]),
			) as ContactSource
			const contacts = new Set(rows.phone_contacts.map((row) => row.record_key)),
				people = new Set(rows.phone_people.map((row) => row.id)),
				scans = new Map(
					rows.phone_contact_scans.map((row) => [JSON.stringify([row.device_pubkey, row.scan_id]), row]),
				),
				warnings: string[] = []
			const time = (value: unknown, label: string, nullable = false) => {
				if (nullable && value === null) return
				if (!Number.isSafeInteger(value) || Number(value) < 0) throw new Error(`Invalid contact ${label}`)
			}
			for (const row of rows.phone_contact_preferences) {
				if (
					![0, 1].includes(Number(row.enabled)) ||
					!["all", "selected"].includes(String(row.collection_mode)) ||
					!Array.isArray(json(row.fields_json, "contact fields"))
				)
					throw new Error("Invalid contact preferences")
				time(row.updated_at, "preference timestamp")
				time(row.last_scan_at, "last scan timestamp", true)
			}
			for (const row of rows.phone_contact_scans) {
				if (!["active", "abandoned", "complete"].includes(String(row.status)))
					throw new Error("Invalid contact scan state")
				time(row.started_at, "scan timestamp")
				time(row.completed_at, "scan completion", true)
			}
			for (const row of [...rows.phone_contacts, ...rows.phone_contact_stage]) {
				const payload = object(row.payload_json, "contact payload")
				if (payload.id !== row.contact_id) throw new Error("Contact payload identity mismatch")
				if (
					row.record_key !== undefined &&
					row.record_key !== `${String(row.device_pubkey)}:${String(row.contact_id)}`
				)
					throw new Error("Contact record identity mismatch")
				time(row.source_updated_at, "provider timestamp")
				time(row.observed_at, "observation timestamp")
				if (row.published_at !== undefined) time(row.published_at, "publication timestamp")
				if (row.scan_id !== undefined && !scans.has(JSON.stringify([row.device_pubkey, row.scan_id])))
					throw new Error("Orphan staged contact; source preserved")
			}
			for (const row of rows.phone_contact_scan_batches) {
				if (!scans.has(JSON.stringify([row.device_pubkey, row.scan_id])))
					throw new Error("Orphan contact batch; source preserved")
				for (const field of ["batch_index", "contact_count", "received_at"]) time(row[field], field)
				if (typeof row.digest !== "string" || !row.digest) throw new Error("Missing contact batch digest")
			}
			for (const row of rows.phone_people) {
				if (!Array.isArray(json(row.aliases_json, "person aliases"))) throw new Error("Invalid person aliases")
				time(row.created_at, "person creation")
				time(row.updated_at, "person update")
			}
			for (const row of rows.phone_contact_person_links) {
				if (!contacts.has(row.record_key) || !people.has(row.person_id))
					throw new Error("Orphan contact/person link; source preserved")
				time(row.linked_at, "person link")
			}
			for (const row of rows.phone_contact_stage) {
				const scan = scans.get(JSON.stringify([row.device_pubkey, row.scan_id]))!
				if (scan.status !== "active")
					warnings.push(
						`Retained staged contact ${String(row.contact_id)} belongs to a ${String(scan.status)} scan; preserved without publishing`,
					)
			}
			return { rows, warnings }
		})()
	} finally {
		db?.close()
		rmSync(temporary, { recursive: true, force: true })
	}
}
function inventory(directory: string, prefix = ""): string[] {
	assertRealDirectory(directory)
	if (!existsSync(directory)) return []
	return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
		if (entry.isSymbolicLink()) throw new Error("Contact destination contains a symlink")
		const path = prefix + entry.name
		if (entry.isDirectory()) return inventory(join(directory, entry.name), path + "/")
		if (!entry.isFile()) throw new Error("Contact destination must contain regular files")
		return [path]
	})
}
export function contactMigrationPlan(directory: string) {
	const source = readContactMigrationSource(directory),
		files = new Map<string, RecordCopy>(),
		destination = join(directory, "phone-contacts"),
		put = (path: string, value: unknown) => files.set(path, envelope(value, 0))
	const devices = new Set(
		[
			...source.rows.phone_contacts,
			...source.rows.phone_contact_preferences,
			...source.rows.phone_contact_scans,
			...source.rows.phone_contact_stage,
			...source.rows.phone_contact_scan_batches,
		].map((row) => String(row.device_pubkey)),
	)
	for (const device of devices) {
		put(`${devicePath(device)}/head.json`, { device_pubkey: device, generation: "legacy", published_at: null })
		put(`${bookPath(device, "legacy")}/inventory.json`, { schemaVersion: 1 })
	}
	for (const row of source.rows.phone_contact_preferences)
		put(`${devicePath(String(row.device_pubkey))}/preferences.json`, row)
	for (const row of source.rows.phone_contact_scans) {
		put(recordPath(`${devicePath(String(row.device_pubkey))}/scans`, String(row.scan_id)) + "/meta.json", row)
		put(`${bookPath(String(row.device_pubkey), `scan:${String(row.scan_id)}`)}/inventory.json`, {
			schemaVersion: 1,
		})
	}
	for (const row of source.rows.phone_contact_scan_batches)
		put(
			`${recordPath(`${devicePath(String(row.device_pubkey))}/scans`, String(row.scan_id))}/batches/${String(row.batch_index).padStart(7, "0")}/meta.json`,
			row,
		)
	for (const row of [...source.rows.phone_contacts, ...source.rows.phone_contact_stage]) {
		const device = String(row.device_pubkey),
			id = String(row.contact_id),
			generation = row.scan_id === undefined ? "legacy" : `scan:${row.scan_id as string}`,
			payload = object(row.payload_json, "contact payload"),
			{ payload_json, ...values } = row,
			path = recordPath(`${bookPath(device, generation)}/contacts`, id)
		put(path + "/body.json", { payload_json })
		put(path + "/meta.json", {
			...values,
			record_key: row.record_key ?? `${device}:${id}`,
			published_at: row.published_at ?? null,
			_id: id,
			_match: {
				phones: Array.isArray(payload.phones) ? payload.phones : [],
				emails: Array.isArray(payload.emails) ? payload.emails : [],
			},
		})
	}
	for (const row of source.rows.phone_people) put(recordPath("people", String(row.id)) + "/meta.json", row)
	for (const row of source.rows.phone_contact_person_links)
		put(recordPath("links", String(row.record_key)) + "/meta.json", row)
	const fingerprint = digest(JSON.stringify(source.rows))
	for (const path of files.keys())
		if (path.endsWith("/inventory.json")) {
			const prefix = path.slice(0, -"inventory.json".length) + "contacts/"
			put(path, {
				schemaVersion: 1,
				count: [...files.keys()].filter((name) => name.startsWith(prefix) && name.endsWith("/meta.json"))
					.length,
			})
		}
	put("state.json", { nextRevision: 1, migrationFingerprint: fingerprint })
	for (const path of inventory(destination)) {
		if (path.endsWith(".tmp") || path.endsWith(".damaged")) continue
		if (path === "initialized") {
			if (readFileSync(join(destination, path), "utf8") !== "initialized\n")
				throw new Error("Invalid contact migration guard")
			continue
		}
		const expected = files.get(path.replace(/\.bak$/, ""))
		if (!expected || !isDeepStrictEqual(readJson(join(destination, path)), expected))
			throw new Error(`Conflicting/newer contact destination: ${path}; preserved`)
	}
	return { source, files, destination, fingerprint }
}
function verifyPlan(plan: ReturnType<typeof contactMigrationPlan>, guard = true) {
	for (const [path, value] of plan.files)
		for (const suffix of ["", ".bak"]) {
			const target = join(plan.destination, path + suffix)
			if (!isDeepStrictEqual(readJson(target), value))
				throw new Error(`Contact migration mismatch: ${path + suffix}`)
			if ((lstatSync(target).mode & 0o777) !== 0o600) throw new Error("Contact files must be private")
		}
	for (const name of ["devices", "people", "links", "receipts", "pending"]) {
		assertRealDirectory(join(plan.destination, name))
		if (!lstatSync(join(plan.destination, name), { throwIfNoEntry: false })?.isDirectory())
			throw new Error(`Missing contact ${name} inventory`)
	}
	if (guard && readFileSync(join(plan.destination, "initialized"), "utf8") !== "initialized\n")
		throw new Error("Contact migration incomplete")
}
export function migratePhoneContacts(root: string, options: { dryRun?: boolean; verify?: boolean } = {}) {
	assertRealDirectory(root)
	const directory = join(root, "users")
	assertRealDirectory(directory)
	if (!existsSync(directory)) throw new Error("Missing user inventory; cannot assume an empty contact store")
	const entries = readdirSync(directory, { withFileTypes: true })
	if (entries.some((entry) => entry.isSymbolicLink())) throw new Error("User inventory contains a symlink")
	const plans = entries
		.filter((entry) => entry.isDirectory())
		.map((entry) => {
			if (!/^[a-z0-9_-]+$/.test(entry.name)) throw new Error("Unsafe user directory")
			return { userId: entry.name, ...contactMigrationPlan(join(directory, entry.name)) }
		})
	if (!options.dryRun)
		for (const plan of plans) {
			if (options.verify) {
				verifyPlan(plan)
				continue
			}
			for (const name of ["devices", "people", "links", "receipts", "pending"])
				mkdirSync(join(plan.destination, name), { recursive: true, mode: 0o700 })
			for (const [path, value] of plan.files) writeCopies(join(plan.destination, path), value)
			verifyPlan(plan, false)
			writeAtomicFile(join(plan.destination, "initialized"), "initialized\n")
			verifyPlan(plan)
		}
	return {
		mode: options.verify ? "verify" : options.dryRun ? "dry-run" : "migrate",
		users: plans.map((plan) => ({
			userId: plan.userId,
			counts: Object.fromEntries(CONTACT_TABLES.map((name) => [name, plan.source.rows[name].length])),
			fingerprint: plan.fingerprint,
			warnings: plan.source.warnings,
		})),
	}
}
