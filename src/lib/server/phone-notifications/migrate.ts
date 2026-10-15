import Database from "better-sqlite3"
import { copyFileSync, existsSync, lstatSync, mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { isDeepStrictEqual } from "node:util"
import { assertRealDirectory, writeAtomicFile } from "../files/atomic.ts"
import { digest, envelope, readJson, writeCopies, type RecordCopy } from "../files/records.ts"
import { devicePath, recordPath } from "./files.ts"
type Row = Record<string, unknown>
export const NOTIFICATION_TABLES = [
	"phone_notifications",
	"phone_notification_preferences",
	"phone_notification_events",
	"phone_notification_commands",
] as const
export type NotificationSource = Record<(typeof NOTIFICATION_TABLES)[number], Row[]>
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
export function readNotificationMigrationSource(directory: string): {
	rows: NotificationSource
	eventSequence: number
	warnings: string[]
} {
	assertRealDirectory(directory)
	if (!existsSync(join(directory, ".state.sqlite"))) {
		if (
			[".state.sqlite-wal", ".state.sqlite-shm", ".sessions.sqlite"].some((name) =>
				existsSync(join(directory, name)),
			) ||
			readdirSync(directory).some((name) => name !== "phone-notifications")
		)
			throw new Error(
				"Existing user data has no state database; verify source availability before notification migration",
			)
		return {
			rows: Object.fromEntries(NOTIFICATION_TABLES.map((name) => [name, []])) as unknown as NotificationSource,
			warnings: [],
			eventSequence: 0,
		}
	}
	const temporary = mkdtempSync(join(tmpdir(), "clara-incoming-notification-migration-"))
	let db: InstanceType<typeof Database> | undefined
	try {
		const names = [".state.sqlite", ".state.sqlite-wal", ".state.sqlite-shm"],
			signature = (name: string) => {
				const stat = lstatSync(join(directory, name), { throwIfNoEntry: false })
				if (!stat) return null
				if (!stat.isFile() || stat.isSymbolicLink())
					throw new Error("Notification sources must be regular files")
				return `${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`
			},
			before = names.map(signature)
		for (let i = 0; i < names.length; i++)
			if (before[i]) copyFileSync(join(directory, names[i]), join(temporary, names[i]))
		if (names.some((name, i) => signature(name) !== before[i]))
			throw new Error("Notification source changed during snapshot; stop writers and retry")
		db = new Database(join(temporary, ".state.sqlite"), { readonly: true, fileMustExist: true })
		db.pragma("query_only=ON")
		const sql = db
		return sql.transaction(() => {
			const present = NOTIFICATION_TABLES.filter((name) =>
				sql.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name),
			)
			if (present.length && present.length !== NOTIFICATION_TABLES.length)
				throw new Error("Incomplete notification source schema; preserve and reconcile the missing tables")
			const rows = Object.fromEntries(
				NOTIFICATION_TABLES.map((name) => [
					name,
					present.includes(name)
						? sql.prepare(`SELECT rowid AS __rowid,* FROM ${name} ORDER BY rowid`).all()
						: [],
				]),
			) as NotificationSource
			const sequenceTable = sql.prepare("SELECT 1 FROM sqlite_master WHERE name='sqlite_sequence'").get()
			const eventSequence = sequenceTable
				? Number(
						(
							sql
								.prepare("SELECT seq FROM sqlite_sequence WHERE name='phone_notification_events'")
								.get() as { seq: number } | undefined
						)?.seq ?? 0,
					)
				: 0
			if (!Number.isSafeInteger(eventSequence) || eventSequence < 0)
				throw new Error("Invalid notification event sequence")
			const items = new Map(rows.phone_notifications.map((row) => [row.record_key, row]))
			for (const row of rows.phone_notifications) {
				const payload = object(row.payload_json, "notification payload")
				if (row.record_key !== `${String(row.device_pubkey)}:${String(row.id)}` || payload.id !== row.id)
					throw new Error("Notification identity mismatch")
				if (![0, 1].includes(Number(row.active))) throw new Error("Invalid notification active state")
			}
			for (const row of rows.phone_notification_preferences)
				if (
					!Number.isSafeInteger(row.retention_days) ||
					Number(row.retention_days) < 1 ||
					Number(row.retention_days) > 3650
				)
					throw new Error("Invalid notification retention")
			for (const row of rows.phone_notification_events) {
				if (!items.has(row.record_key)) throw new Error("Orphan notification lifecycle event; source preserved")
				object(row.payload_json, "notification event payload")
				if (!["posted", "updated", "ranking", "removed"].includes(String(row.event_type)))
					throw new Error("Invalid notification lifecycle event")
			}
			for (const row of rows.phone_notification_commands) {
				const item = items.get(row.record_key)
				if (!item || item.device_pubkey !== row.device_pubkey || item.id !== row.notification_id)
					throw new Error("Orphan/mismatched notification command; source preserved")
				if (
					!["open", "dismiss", "snooze", "invoke"].includes(String(row.action_type)) ||
					!["pending_confirmation", "executed", "denied", "expired", "failed"].includes(String(row.status)) ||
					row.confirmation_policy !== "always"
				)
					throw new Error("Invalid notification action state")
				if (row.result_json !== null) object(row.result_json, "notification command result")
			}
			for (const rowsOfTable of Object.values(rows))
				for (const row of rowsOfTable) {
					for (const [key, value] of Object.entries(row))
						if (key.endsWith("_at") || key === "event_id" || key === "__rowid") {
							if (value !== null && (!Number.isSafeInteger(value) || Number(value) < 0))
								throw new Error(`Invalid notification ${key}`)
						}
				}
			const warnings: string[] = []
			return { rows, eventSequence, warnings }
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
		if (entry.isSymbolicLink()) throw new Error("Notification destination contains a symlink")
		const path = prefix + entry.name
		if (entry.isDirectory()) return inventory(join(directory, entry.name), path + "/")
		if (!entry.isFile()) throw new Error("Notification destination must contain regular files")
		return [path]
	})
}
export function notificationMigrationPlan(directory: string) {
	const source = readNotificationMigrationSource(directory),
		files = new Map<string, RecordCopy>(),
		destination = join(directory, "phone-notifications"),
		put = (path: string, value: unknown) => files.set(path, envelope(value, 0))
	const devices = new Map<
		string,
		{ device_pubkey: string; counts: { items: number; events: number; commands: number } }
	>()
	const device = (key: string) => {
		let item = devices.get(key)
		if (!item) {
			item = { device_pubkey: key, counts: { items: 0, events: 0, commands: 0 } }
			devices.set(key, item)
		}
		return item
	}
	const add = (kind: "items" | "events" | "commands", key: string, id: string, row: Row, bodyKeys: string[]) => {
		const { __rowid, ...values } = row,
			path = recordPath(`${devicePath(key)}/${kind}`, id)
		put(path + "/meta.json", {
			...Object.fromEntries(Object.entries(values).filter(([name]) => !bodyKeys.includes(name))),
			_id: id,
			_order: __rowid,
		})
		put(path + "/body.json", Object.fromEntries(bodyKeys.map((name) => [name, values[name]])))
		device(key).counts[kind]++
	}
	for (const row of source.rows.phone_notifications)
		add("items", String(row.device_pubkey), String(row.id), row, ["payload_json"])
	const items = new Map(source.rows.phone_notifications.map((row) => [row.record_key, row]))
	for (const row of source.rows.phone_notification_events)
		add("events", String(items.get(row.record_key)!.device_pubkey), String(row.event_id), row, ["payload_json"])
	for (const row of source.rows.phone_notification_commands)
		add("commands", String(row.device_pubkey), String(row.id), row, ["input_text", "result_json"])
	for (const { __rowid: _rowid, ...row } of source.rows.phone_notification_preferences) {
		device(String(row.device_pubkey))
		put(`${devicePath(String(row.device_pubkey))}/preferences.json`, row)
	}
	for (const [key, row] of devices) put(`${devicePath(key)}/meta.json`, row)
	put("catalog.json", { devices: [...devices.keys()] })
	const max = (values: unknown[]) => values.reduce<number>((max, value) => Math.max(max, Number(value)), 0)
	put("allocation.json", {
		nextEventId:
			Math.max(source.eventSequence, max(source.rows.phone_notification_events.map((row) => row.event_id))) + 1,
		nextOrder: max(Object.values(source.rows).flatMap((rows) => rows.map((row) => row.__rowid))) + 1,
	})
	const fingerprint = digest(JSON.stringify({ rows: source.rows, eventSequence: source.eventSequence }))
	put("state.json", { nextRevision: 1, migrationFingerprint: fingerprint })
	for (const path of inventory(destination)) {
		if (path.endsWith(".tmp") || path.endsWith(".damaged")) continue
		if (path === "initialized") {
			if (readFileSync(join(destination, path), "utf8") !== "initialized\n")
				throw new Error("Invalid notification migration guard")
			continue
		}
		const expected = files.get(path.replace(/\.bak$/, ""))
		if (!expected || !isDeepStrictEqual(readJson(join(destination, path)), expected))
			throw new Error(`Conflicting/newer notification destination: ${path}; preserved`)
	}
	return { source, files, destination, fingerprint }
}
function verifyPlan(plan: ReturnType<typeof notificationMigrationPlan>, guard = true) {
	for (const [path, value] of plan.files)
		for (const suffix of ["", ".bak"]) {
			const target = join(plan.destination, path + suffix)
			if (!isDeepStrictEqual(readJson(target), value))
				throw new Error(`Notification migration mismatch: ${path + suffix}`)
			if ((lstatSync(target).mode & 0o777) !== 0o600) throw new Error("Notification files must be private")
		}
	for (const name of ["devices", "receipts", "pending"]) {
		assertRealDirectory(join(plan.destination, name))
		if (!lstatSync(join(plan.destination, name), { throwIfNoEntry: false })?.isDirectory())
			throw new Error(`Missing notification ${name} inventory`)
	}
	if (guard && readFileSync(join(plan.destination, "initialized"), "utf8") !== "initialized\n")
		throw new Error("Notification migration incomplete")
}
export function migratePhoneNotifications(root: string, options: { dryRun?: boolean; verify?: boolean } = {}) {
	assertRealDirectory(root)
	const directory = join(root, "users")
	assertRealDirectory(directory)
	if (!existsSync(directory)) throw new Error("Missing user inventory; cannot assume an empty notification store")
	const entries = readdirSync(directory, { withFileTypes: true })
	if (entries.some((entry) => entry.isSymbolicLink())) throw new Error("User inventory contains a symlink")
	const plans = entries
		.filter((entry) => entry.isDirectory())
		.map((entry) => {
			if (!/^[a-z0-9_-]+$/.test(entry.name)) throw new Error("Unsafe user directory")
			return { userId: entry.name, ...notificationMigrationPlan(join(directory, entry.name)) }
		})
	if (!options.dryRun)
		for (const plan of plans) {
			if (options.verify) {
				verifyPlan(plan)
				continue
			}
			for (const name of ["devices", "receipts", "pending"])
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
			counts: Object.fromEntries(NOTIFICATION_TABLES.map((name) => [name, plan.source.rows[name].length])),
			fingerprint: plan.fingerprint,
			eventSequence: plan.source.eventSequence,
			warnings: plan.source.warnings,
		})),
	}
}
