import Database from "better-sqlite3"
import { createHash } from "node:crypto"
import { lstatSync, mkdirSync, readdirSync, mkdtempSync, copyFileSync, rmSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { isDeepStrictEqual } from "node:util"
import { assertRealDirectory, writeAtomicFile } from "../files/atomic.ts"
import {
	parseNotification,
	parseState,
	readNotificationJson,
	NotificationRecords,
	notificationRelativePath,
	type NotificationRecord,
	type NotificationState,
} from "./records.ts"

interface MigrationState extends NotificationState {
	migrationFingerprint: string
	migrationComplete: boolean
}
export function readNotificationMigrationSource(directory: string): {
	items: NotificationRecord[]
	nextId: number
	orphanReceipts: number
} {
	assertRealDirectory(directory)
	const source = join(directory, ".state.sqlite")
	if (!lstatSync(source, { throwIfNoEntry: false })) {
		if (lstatSync(join(directory, ".sessions.sqlite"), { throwIfNoEntry: false }))
			throw new Error("Chat migration is required before notification migration")
		return { items: [], nextId: 1, orphanReceipts: 0 }
	}
	const temporary = mkdtempSync(join(tmpdir(), "clara-notification-migration-"))
	let db: InstanceType<typeof Database> | undefined
	try {
		const signature = (path: string) => {
			const stat = lstatSync(path, { throwIfNoEntry: false })
			if (!stat) return null
			if (!stat.isFile() || stat.isSymbolicLink())
				throw new Error("Notification SQLite sources must be regular files")
			return `${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`
		}
		const names = [".state.sqlite", ".state.sqlite-wal"]
		const before = names.map((name) => signature(join(directory, name)))
		for (let i = 0; i < names.length; i++)
			if (before[i]) copyFileSync(join(directory, names[i]), join(temporary, names[i]))
		if (names.some((name, i) => signature(join(directory, name)) !== before[i]))
			throw new Error("Notification source changed during snapshot; stop writers and retry")
		db = new Database(join(temporary, ".state.sqlite"), { readonly: true, fileMustExist: true })
		const sourceDb = db
		sourceDb.pragma("query_only=ON")
		return sourceDb.transaction(() => {
			const table = (name: string) =>
				Boolean(sourceDb.prepare("SELECT 1 FROM sqlite_master WHERE name=? AND type='table'").get(name))
			const items = table("mobile_notifications")
				? (
						sourceDb.prepare("SELECT * FROM mobile_notifications ORDER BY id").all() as Record<
							string,
							unknown
						>[]
					).map((row) =>
						parseNotification({
							...row,
							target_device_pubkey: row.target_device_pubkey ?? null,
							revision: 0,
							receipts: {},
						}),
					)
				: []
			const byId = new Map(items.map((item) => [item.id, item]))
			let orphanReceipts = 0
			if (table("mobile_notification_receipts"))
				for (const row of sourceDb
					.prepare(
						"SELECT notification_id,device_pubkey,delivered_at FROM mobile_notification_receipts ORDER BY notification_id,device_pubkey",
					)
					.all() as { notification_id: number; device_pubkey: string; delivered_at: number }[]) {
					const item = byId.get(row.notification_id)
					if (!item) {
						orphanReceipts++
						continue
					}
					item.receipts = { ...item.receipts, [row.device_pubkey]: row.delivered_at }
				}
			const sequence = table("sqlite_sequence")
				? (sourceDb.prepare("SELECT seq FROM sqlite_sequence WHERE name='mobile_notifications'").get() as
						| { seq: number }
						| undefined)
				: undefined
			if (sequence && (!Number.isSafeInteger(sequence.seq) || sequence.seq < 0))
				throw new Error("Invalid notification allocation counter")
			return {
				items: items.map(parseNotification),
				nextId: items.reduce((max, item) => Math.max(max, item.id), sequence?.seq ?? 0) + 1,
				orphanReceipts,
			}
		})()
	} finally {
		db?.close()
		rmSync(temporary, { recursive: true, force: true })
	}
}

/** Offline conversion with a bounded completion receipt, so reruns cannot resurrect later deletions. */
export function migrateNotificationUser(root: string, options: { dryRun?: boolean; verify?: boolean } = {}) {
	const source = readNotificationMigrationSource(root),
		destination = join(root, "notifications"),
		files = new NotificationRecords(destination)
	const fingerprint = createHash("sha256").update(JSON.stringify(source)).digest("hex")
	const state: MigrationState = {
		revision: 1,
		nextId: source.nextId,
		migrationFingerprint: fingerprint,
		migrationComplete: true,
	}
	const records = [
		...source.items.map((item) => ({
			path: notificationRelativePath(item.id),
			value: item,
			parse: parseNotification,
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
				if (entry.isSymbolicLink()) throw new Error(`Notification destination contains a symlink: ${path}`)
				if (entry.isDirectory()) {
					if ((lstatSync(join(destination, path)).mode & 0o777) !== 0o700)
						throw new Error(`Notification directories must be private: ${path}`)
					scan(path)
				} else if (/\.json(?:\.bak)?$/.test(entry.name) && !expected.has(path.replace(/\.bak$/, "")))
					throw new Error(`Unexpected notification destination record: ${path}`)
			}
		}
		for (const directory of ["items", "operations"]) scan(directory)
	}
	const verify = (guardRequired = true) => {
		for (const record of [...records, { path: "state.json", value: state, parse: parseState }])
			for (const suffix of ["", ".bak"]) {
				const path = join(destination, record.path + suffix)
				if (!isDeepStrictEqual(readNotificationJson<{ revision: number }>(path, record.parse), record.value))
					throw new Error(`Notification migration mismatch at ${record.path}; files preserved`)
				if ((lstatSync(path).mode & 0o777) !== 0o600)
					throw new Error(`Notification record must be private (0600): ${record.path}`)
			}
		verifyInventory()
		for (const directory of ["", "items", "operations"]) {
			const stat = lstatSync(join(destination, directory))
			if (!stat.isDirectory() || (stat.mode & 0o777) !== 0o700)
				throw new Error("Notification directories must be private (0700)")
		}
		if (!guardRequired) return
		const guard = lstatSync(join(destination, "initialized"))
		if (!guard.isFile() || guard.isSymbolicLink() || (guard.mode & 0o777) !== 0o600)
			throw new Error("Notification initialization guard must be private")
	}
	if (options.verify) {
		verify()
		return {
			status: "verified",
			path: destination,
			notifications: source.items.length,
			acknowledgments: source.items.reduce((sum, item) => sum + Object.keys(item.receipts).length, 0),
			orphanReceipts: source.orphanReceipts,
		}
	}
	if (saved?.migrationComplete && exists("initialized"))
		return {
			status: "preserved-existing",
			path: destination,
			notifications: source.items.length,
			acknowledgments: source.items.reduce((sum, item) => sum + Object.keys(item.receipts).length, 0),
			orphanReceipts: source.orphanReceipts,
		}
	if (saved && saved.migrationFingerprint !== fingerprint)
		throw new Error("Existing notification destination belongs to another source; files preserved")
	if (saved && (saved.nextId !== source.nextId || saved.revision > 1))
		throw new Error("Existing notification allocation state is newer; preserved")
	verifyInventory()
	for (const record of records)
		for (const suffix of ["", ".bak"])
			if (
				exists(record.path + suffix) &&
				!isDeepStrictEqual(
					readNotificationJson<{ revision: number }>(join(destination, record.path + suffix), record.parse),
					record.value,
				)
			)
				throw new Error(`Existing notification destination differs: ${record.path}; preserved`)
	if (options.dryRun)
		return {
			status: "would-migrate",
			path: destination,
			notifications: source.items.length,
			acknowledgments: source.items.reduce((sum, item) => sum + Object.keys(item.receipts).length, 0),
			orphanReceipts: source.orphanReceipts,
		}
	for (const directory of ["items", "operations"]) {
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
					readNotificationJson<{ revision: number }>(join(destination, record.path + suffix), record.parse),
					record.value,
				)
			)
				throw new Error(`Notification migration mismatch at ${record.path}; files preserved`)
	verifyInventory()
	if (!files.write("state.json", state, parseState))
		throw new Error("Notification migration state save incomplete; rerun before starting Core")
	verify(false)
	writeAtomicFile(join(destination, "initialized"), "initialized\n")
	verify()
	return {
		status: "migrated",
		path: destination,
		notifications: source.items.length,
		acknowledgments: source.items.reduce((sum, item) => sum + Object.keys(item.receipts).length, 0),
		orphanReceipts: source.orphanReceipts,
	}
}

export function notificationMigrationUsers(root: string): string[] {
	const users = new Set<string>()
	const directory = join(root, "users")
	assertRealDirectory(directory)
	if (lstatSync(directory, { throwIfNoEntry: false }))
		for (const entry of readdirSync(directory, { withFileTypes: true })) {
			if (!entry.isDirectory() || entry.isSymbolicLink() || !/^[a-z0-9_-]+$/.test(entry.name))
				throw new Error("Invalid notification user directory")
			users.add(entry.name)
		}
	const registry = join(root, "shared/users.json")
	if (lstatSync(registry, { throwIfNoEntry: false })) {
		const value = readNotificationJson(registry, (value) => value) as { users?: { id?: unknown }[] }
		if (!Array.isArray(value.users)) throw new Error("Invalid notification user registry")
		for (const user of value.users) {
			if (typeof user.id !== "string" || !/^[a-z0-9_-]+$/.test(user.id))
				throw new Error("Invalid notification user ID")
			users.add(user.id)
		}
	}
	return [...users].sort()
}
export function migrateNotifications(root: string, options: { dryRun?: boolean; verify?: boolean } = {}) {
	const users = notificationMigrationUsers(root)
	if (!options.verify && !options.dryRun)
		for (const user of users) migrateNotificationUser(join(root, "users", user), { dryRun: true })
	return { users: users.map((user) => ({ user, ...migrateNotificationUser(join(root, "users", user), options) })) }
}
