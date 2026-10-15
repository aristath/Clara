import Database from "better-sqlite3"
import { lstatSync } from "node:fs"
import { join } from "node:path"
import { isDeepStrictEqual } from "node:util"
import { EMPTY_STATUS, parseStatus, readStatusFile, statusPath } from "./record.ts"
import { assertRealDirectory, writeAtomicFile } from "../files/atomic.ts"

/** Explicit offline conversion. SQLite remains untouched and is never a runtime fallback. */
export function migrateStatus(root: string, options: { dryRun?: boolean; verify?: boolean } = {}) {
	const db = new Database(join(root, "app.sqlite"), { readonly: true, fileMustExist: true })
	let status = EMPTY_STATUS
	try {
		db.pragma("query_only = ON")
		const row = db.prepare("SELECT value_json FROM app_settings WHERE key = ?").get("clara_status") as
			| { value_json: string }
			| undefined
		if (row) status = parseStatus(row.value_json)
	} finally {
		db.close()
	}
	const path = statusPath(root),
		backup = `${path}.bak`
	assertRealDirectory(join(root, "shared"))
	if (options.verify) {
		for (const file of [path, backup]) {
			if (!isDeepStrictEqual(readStatusFile(file), status))
				throw new Error(`Shared status migration mismatch at ${file}; files were not changed`)
			if ((lstatSync(file).mode & 0o777) !== 0o600)
				throw new Error(`Shared status must be private (0600): ${file}`)
		}
		return { status: "verified", path }
	}
	if (lstatSync(path, { throwIfNoEntry: false })) return { status: "preserved-existing", path }
	const backupInfo = lstatSync(backup, { throwIfNoEntry: false })
	if (backupInfo && !isDeepStrictEqual(readStatusFile(backup), status))
		throw new Error(`Existing shared status backup differs from SQLite: ${backup}; preserved without changes`)
	if (options.dryRun) return { status: "would-migrate", path }
	const text = JSON.stringify(status, null, 2) + "\n"
	if (!backupInfo) writeAtomicFile(backup, text, true)
	writeAtomicFile(path, text, true)
	return { status: "migrated", path }
}
