import Database from "better-sqlite3"
import { createHash } from "node:crypto"
import { lstatSync, mkdirSync, readdirSync, mkdtempSync, copyFileSync, rmSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { isDeepStrictEqual } from "node:util"
import { assertRealDirectory, writeAtomicFile } from "../files/atomic.ts"
import {
	parseEvent,
	parseState,
	readEventJson,
	EventRecords,
	eventRelativePath,
	type EventRecord,
	type EventState,
} from "./records.ts"
import { parseEventOutbox, type EventOutboxRecord } from "./outbox-records.ts"
import { outboxRelativePath } from "./file-store.ts"

interface MigrationState extends EventState {
	migrationFingerprint: string
	migrationComplete: boolean
}
export function readEventMigrationSource(root: string): {
	items: EventRecord[]
	events: EventOutboxRecord[]
	nextId: number
} {
	// Open only a private copy, so SQLite cannot create or alter the source SHM/WAL files.
	const temporary = mkdtempSync(join(tmpdir(), "clara-event-migration-"))
	let db: InstanceType<typeof Database> | undefined
	try {
		const signature = (path: string) => {
			const stat = lstatSync(path, { throwIfNoEntry: false })
			if (!stat) return null
			if (!stat.isFile() || stat.isSymbolicLink()) throw new Error("Event SQLite sources must be regular files")
			return `${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`
		}
		const names = ["events.sqlite", "events.sqlite-wal"]
		const before = names.map((name) => signature(join(root, name)))
		if (!before[0]) throw new Error("Source events.sqlite not found")
		for (let i = 0; i < names.length; i++)
			if (before[i]) copyFileSync(join(root, names[i]), join(temporary, names[i]))
		if (names.some((name, i) => signature(join(root, name)) !== before[i]))
			throw new Error("Source events changed while taking a snapshot; stop writers and retry")
		db = new Database(join(temporary, "events.sqlite"), { readonly: true, fileMustExist: true })
		const sourceDb = db
		sourceDb.pragma("query_only = ON")
		// One consistent read transaction, including WAL content; never change the source schema or journal.
		return sourceDb.transaction(() => {
			const table = (name: string) =>
				Boolean(sourceDb.prepare("SELECT 1 FROM sqlite_master WHERE name=? AND type='table'").get(name))
			if (!table("event_items")) throw new Error("Source events.sqlite has no event_items table")
			const decode = (value: unknown): unknown => {
				if (typeof value !== "string") throw new Error("Malformed event JSON source column")
				return JSON.parse(value)
			}
			const items = (
				sourceDb.prepare("SELECT * FROM event_items ORDER BY id").all() as Record<string, unknown>[]
			).map((row) => {
				if (row.all_day !== 0 && row.all_day !== 1) throw new Error("Invalid source event all-day flag")
				return parseEvent({
					revision: 0,
					id: row.id,
					title: row.title,
					description: row.description ?? "",
					allDay: row.all_day === 1,
					metadata: decode(row.metadata),
					at: decode(row.at),
					duration: row.duration,
					recurrence: row.recurrence === null ? null : decode(row.recurrence),
					createdAt: row.created_at ?? 0,
					updatedAt: row.updated_at ?? row.created_at ?? 0,
				})
			})
			const events = table("automation_event_outbox")
				? (
						sourceDb.prepare("SELECT * FROM automation_event_outbox ORDER BY event_id").all() as Record<
							string,
							unknown
						>[]
					).map((row) => {
						const record = parseEventOutbox({
							revision: 0,
							event: decode(row.event_json),
							createdAt: row.created_at,
							attempts: row.attempts,
							nextAttemptAt: row.next_attempt_at,
							lastError: row.last_error,
							deliveredAt: row.delivered_at,
						})
						if (record.event.id !== row.event_id)
							throw new Error("Source automation event identity mismatch")
						return record
					})
				: []
			const sequence = table("sqlite_sequence")
				? (sourceDb.prepare("SELECT seq FROM sqlite_sequence WHERE name='event_items'").get() as
						| { seq: number }
						| undefined)
				: undefined
			if (sequence && (!Number.isSafeInteger(sequence.seq) || sequence.seq < 0))
				throw new Error("Invalid source event allocation counter")
			const nextId = items.reduce((max, item) => Math.max(max, item.id), sequence?.seq ?? 0) + 1
			return { items, events, nextId }
		})()
	} finally {
		db?.close()
		rmSync(temporary, { recursive: true, force: true })
	}
}

/** Offline conversion with a bounded completion receipt, so reruns cannot resurrect later deletions. */
export function migrateEvents(root: string, options: { dryRun?: boolean; verify?: boolean } = {}) {
	const source = readEventMigrationSource(root),
		destination = join(root, "shared", "events"),
		files = new EventRecords(destination)
	const fingerprint = createHash("sha256").update(JSON.stringify(source)).digest("hex")
	const state: MigrationState = {
		revision: 1,
		nextId: source.nextId,
		migrationFingerprint: fingerprint,
		migrationComplete: true,
	}
	const records = [
		...source.items.map((item) => ({
			path: eventRelativePath(item.id),
			value: item,
			parse: parseEvent,
		})),
		...source.events.map((event) => ({
			path: outboxRelativePath(event.event.id),
			value: event,
			parse: parseEventOutbox,
		})),
	]
	parseState(state)
	assertRealDirectory(destination)
	const exists = (path: string) => Boolean(lstatSync(join(destination, path), { throwIfNoEntry: false }))
	let saved: MigrationState | undefined
	if (exists("state.json") || exists("state.json.bak")) saved = files.read("state.json", parseState) as MigrationState
	const verifyInventory = () => {
		const expected = new Set(records.map((record) => record.path))
		const scan = (directory: string): void => {
			const full = join(destination, directory)
			assertRealDirectory(full)
			if (!lstatSync(full, { throwIfNoEntry: false })) return
			for (const entry of readdirSync(full, { withFileTypes: true })) {
				const path = directory + "/" + entry.name
				if (entry.isSymbolicLink()) throw new Error(`Event destination contains a symlink: ${path}`)
				if (entry.isDirectory()) {
					if ((lstatSync(join(destination, path)).mode & 0o777) !== 0o700)
						throw new Error(`Event directories must be private: ${path}`)
					scan(path)
				} else if (/\.json(?:\.bak)?$/.test(entry.name) && !expected.has(path.replace(/\.bak$/, "")))
					throw new Error(`Unexpected event destination record: ${path}`)
			}
		}
		for (const directory of ["items", "outbox", "operations"]) scan(directory)
	}
	const verify = (guardRequired = true) => {
		for (const record of [...records, { path: "state.json", value: state, parse: parseState }])
			for (const suffix of ["", ".bak"]) {
				const path = join(destination, record.path + suffix)
				if (!isDeepStrictEqual(readEventJson<{ revision: number }>(path, record.parse), record.value))
					throw new Error(`Event migration mismatch at ${record.path}; files preserved`)
				if ((lstatSync(path).mode & 0o777) !== 0o600)
					throw new Error(`Event record must be private (0600): ${record.path}`)
			}
		verifyInventory()
		for (const directory of ["", "items", "outbox", "operations"]) {
			const stat = lstatSync(join(destination, directory))
			if (!stat.isDirectory() || (stat.mode & 0o777) !== 0o700)
				throw new Error("Event directories must be private (0700)")
		}
		if (!guardRequired) return
		const guard = lstatSync(join(destination, "initialized"))
		if (!guard.isFile() || guard.isSymbolicLink() || (guard.mode & 0o777) !== 0o600)
			throw new Error("Event initialization guard must be private")
	}
	if (options.verify) {
		verify()
		return {
			status: "verified",
			path: destination,
			events: source.items.length,
			outboxRecords: source.events.length,
		}
	}
	if (saved?.migrationComplete && exists("initialized")) return { status: "preserved-existing", path: destination }
	if (saved && saved.migrationFingerprint !== fingerprint)
		throw new Error("Existing event destination belongs to another source; files preserved")
	if (saved && (saved.nextId !== source.nextId || saved.revision > 1))
		throw new Error("Existing event allocation state is newer; preserved")
	verifyInventory()
	for (const record of records)
		for (const suffix of ["", ".bak"])
			if (
				exists(record.path + suffix) &&
				!isDeepStrictEqual(
					readEventJson<{ revision: number }>(join(destination, record.path + suffix), record.parse),
					record.value,
				)
			)
				throw new Error(`Existing event destination differs: ${record.path}; preserved`)
	if (options.dryRun)
		return {
			status: "would-migrate",
			path: destination,
			events: source.items.length,
			outboxRecords: source.events.length,
		}
	for (const directory of ["items", "operations", "outbox"]) {
		assertRealDirectory(join(destination, directory))
		mkdirSync(join(destination, directory), { recursive: true, mode: 0o700 })
	}
	if (!saved) files.write("state.json", { ...state, revision: 0, migrationComplete: false }, parseState)
	for (const record of records) {
		const text = JSON.stringify(record.value, null, 2) + "\n"
		if (!exists(record.path + ".bak")) writeAtomicFile(join(destination, record.path + ".bak"), text, true)
		if (!exists(record.path)) writeAtomicFile(join(destination, record.path), text, true)
	}
	// Validate actual records before publishing the completion guard.
	for (const record of records)
		for (const suffix of ["", ".bak"])
			if (
				!isDeepStrictEqual(
					readEventJson<{ revision: number }>(join(destination, record.path + suffix), record.parse),
					record.value,
				)
			)
				throw new Error(`Event migration mismatch at ${record.path}; files preserved`)
	verifyInventory()
	if (!files.write("state.json", state, parseState))
		throw new Error("Event migration state save incomplete; rerun before starting Core")
	verify(false)
	writeAtomicFile(join(destination, "initialized"), "initialized\n")
	verify()
	return { status: "migrated", path: destination, events: source.items.length, outboxRecords: source.events.length }
}
