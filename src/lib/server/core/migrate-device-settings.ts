import Database from "better-sqlite3"
import { existsSync, lstatSync } from "node:fs"
import { join } from "node:path"
import { isDeepStrictEqual } from "node:util"
import { deviceSettingsPath, parseDeviceSettings, readDeviceSettingsFile } from "./device-settings.ts"
import { assertRealDirectory, writeAtomicFile } from "../files/atomic.ts"

/** Offline only. Every SQLite record, including the source row, remains untouched. */
export function migrateDeviceSettings(root: string, options: { dryRun?: boolean; verify?: boolean } = {}) {
	const db = new Database(join(root, "app.sqlite"), { readonly: true, fileMustExist: true })
	let settings: Record<string, unknown>
	try {
		db.pragma("query_only = ON")
		const row = db.prepare("SELECT value_json FROM app_settings WHERE key = ?").get("device_settings") as
			| { value_json: string }
			| undefined
		settings = row ? parseDeviceSettings(row.value_json) : {}
	} finally {
		db.close()
	}
	const path = deviceSettingsPath(root)
	const backup = `${path}.bak`
	assertRealDirectory(join(root, "shared"))
	if (options.verify) {
		for (const file of [path, backup]) {
			if (!isDeepStrictEqual(readDeviceSettingsFile(file), settings))
				throw new Error(`Device settings migration mismatch at ${file}; existing files were not changed`)
			if ((lstatSync(file).mode & 0o777) !== 0o600)
				throw new Error(`Device settings must be private (mode 0600): ${file}`)
		}
		return { status: "verified", path }
	}
	if (lstatSync(path, { throwIfNoEntry: false })) return { status: "preserved-existing", path }
	if (existsSync(backup) || lstatSync(backup, { throwIfNoEntry: false })) {
		if (!isDeepStrictEqual(readDeviceSettingsFile(backup), settings))
			throw new Error(`Existing backup differs from SQLite: ${backup}; it was not changed`)
	}
	if (options.dryRun) return { status: "would-migrate", path }
	const text = `${JSON.stringify(settings, null, 2)}\n`
	if (!existsSync(backup)) writeAtomicFile(backup, text, true)
	writeAtomicFile(path, text, true)
	return { status: "migrated", path }
}
