import Database from "better-sqlite3"
import { lstatSync } from "node:fs"
import { join } from "node:path"
import { isDeepStrictEqual } from "node:util"
import { assertRealDirectory, writeAtomicFile } from "../files/atomic.ts"
import {
	parseAuthRecord,
	parseDeviceRegistry,
	readSecurityFile,
	securityInitializedPath,
	type AuthRecord,
	type DeviceRecord,
} from "./security-records.ts"

/** Offline conversion only. The source database is read-only, never a runtime fallback. */
export function migrateAuth(root: string, options: { dryRun?: boolean; verify?: boolean } = {}) {
	const db = new Database(join(root, "app.sqlite"), { readonly: true, fileMustExist: true })
	let auth: AuthRecord, registry: ReturnType<typeof parseDeviceRegistry>
	try {
		db.pragma("query_only = ON")
		const hasTable = (name: string) =>
			Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE name=? AND type='table'").get(name))
		const setting = (key: string): { value: unknown; updatedAt: number | null } => {
			const row = hasTable("app_settings")
				? (db.prepare("SELECT value_json,updated_at FROM app_settings WHERE key=?").get(key) as
						| { value_json: string; updated_at: number }
						| undefined)
				: undefined
			if (!row) return { value: null, updatedAt: null }
			if (typeof row.updated_at !== "number" || !Number.isFinite(row.updated_at))
				throw new Error(`Malformed SQLite authentication timestamp: ${key}`)
			try {
				return { value: JSON.parse(row.value_json), updatedAt: row.updated_at }
			} catch {
				throw new Error(`Malformed SQLite authentication setting: ${key}`)
			}
		}
		const secret = setting("auth_secret"),
			attempts = setting("auth_attempts")
		// A present but null/malformed source is not an absent initial value.
		if (secret.updatedAt !== null && !(typeof secret.value === "string" && secret.value.length >= 32))
			throw new Error("Malformed SQLite auth_secret")
		auth = parseAuthRecord({
			revision: 0,
			secret: secret.value,
			secretUpdatedAt: secret.updatedAt,
			attemptsUpdatedAt: attempts.updatedAt,
			attempts: attempts.updatedAt === null ? {} : attempts.value,
		})
		const devices = hasTable("paired_devices")
			? (db.prepare("SELECT * FROM paired_devices ORDER BY id").all() as DeviceRecord[])
			: []
		const sequence = hasTable("sqlite_sequence")
			? (db.prepare("SELECT seq FROM sqlite_sequence WHERE name='paired_devices'").get() as
					| { seq: number }
					| undefined)
			: undefined
		registry = parseDeviceRegistry({
			revision: 0,
			nextId: devices.reduce((maximum, device) => Math.max(maximum, device.id), sequence?.seq ?? 0) + 1,
			devices,
		})
	} finally {
		db.close()
	}
	assertRealDirectory(join(root, "shared"))
	const destinations = [
		{ name: "auth", value: auth, parse: parseAuthRecord },
		{ name: "paired-devices", value: registry, parse: parseDeviceRegistry },
	] as const
	// Preflight both files before publishing either: malformed/conflicting recovery data stays untouched.
	const reports = destinations.map(({ name, value, parse }) => {
		const path = join(root, "shared", `${name}.json`),
			backup = `${path}.bak`
		const read = (file: string) => readSecurityFile(file, parse as (value: unknown) => unknown)
		if (options.verify) {
			for (const file of [path, backup]) {
				if (!isDeepStrictEqual(read(file), value)) throw new Error(`Authentication migration mismatch: ${name}`)
				if ((lstatSync(file).mode & 0o777) !== 0o600)
					throw new Error(`Security record must be private (0600): ${name}`)
			}
			return { name, path, status: "verified" }
		}
		if (lstatSync(path, { throwIfNoEntry: false })) return { name, path, status: "preserved-existing" }
		if (lstatSync(backup, { throwIfNoEntry: false }) && !isDeepStrictEqual(read(backup), value))
			throw new Error(`Existing recovery record differs from SQLite: ${name}; preserved without changes`)
		return { name, path, status: options.dryRun ? "would-migrate" : "migrated" }
	})
	if (!options.dryRun && !options.verify)
		for (const [index, { value }] of destinations.entries()) {
			const report = reports[index]
			if (report.status !== "migrated") continue
			const text = JSON.stringify(value, null, 2) + "\n"
			if (!lstatSync(`${report.path}.bak`, { throwIfNoEntry: false }))
				writeAtomicFile(`${report.path}.bak`, text, true)
			writeAtomicFile(report.path, text, true)
		}
	const marker = securityInitializedPath(root)
	if (options.verify) {
		if ((lstatSync(marker).mode & 0o777) !== 0o600 || lstatSync(marker).isSymbolicLink())
			throw new Error("Missing/private security initialization marker required")
	} else if (!options.dryRun && !lstatSync(marker, { throwIfNoEntry: false }))
		writeAtomicFile(marker, "initialized\n", true)
	return { records: reports }
}
