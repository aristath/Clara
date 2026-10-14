import Database from "better-sqlite3"
import { existsSync, lstatSync, readdirSync } from "node:fs"
import { join } from "node:path"
import { isDeepStrictEqual } from "node:util"
import { assertRealDirectory, writeAtomicFile } from "../files/atomic.ts"
import { parseMediaRecord, readMediaRecordFile, type MediaRecord } from "../chat/media-records.ts"

/** Pure conversion preserves unknown columns and nested generation data. */
export function legacyMediaRecord(row: Record<string, unknown>): MediaRecord {
	const { storage_key, mime_type, size_bytes, created_at, provenance, people, tags, ...rest } = row
	const value = {
		...rest,
		storageKey: storage_key,
		mimeType: mime_type,
		sizeBytes: size_bytes,
		createdAt: created_at,
		description: row.description ?? "",
		people: people == null ? [] : parseColumn(people),
		tags: tags == null ? [] : parseColumn(tags),
		provenance: provenance == null ? null : parseColumn(provenance),
	}
	return parseMediaRecord(JSON.stringify(value), String(row.id))
}

function parseColumn(value: unknown): unknown {
	if (typeof value !== "string") throw new Error("Legacy media JSON column must be text")
	return JSON.parse(value) as unknown
}

/** Offline only: SQLite is opened read-only and never used by the runtime catalog. */
export function migrateMediaMetadata(root: string, options: { dryRun?: boolean; verify?: boolean } = {}) {
	const users = join(root, "users")
	assertRealDirectory(users)
	const report: { user: string; records: number; migrated: number; preserved: number; status: string }[] = []
	if (!existsSync(users)) return report
	for (const entry of readdirSync(users, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
		if (!entry.isDirectory()) continue
		const userDir = join(users, entry.name)
		const source = join(userDir, ".state.sqlite")
		if (!existsSync(source)) continue
		if (!lstatSync(source).isFile() || lstatSync(source).isSymbolicLink())
			throw new Error(`Invalid media source for ${entry.name}`)
		const db = new Database(source, { readonly: true, fileMustExist: true })
		let records: MediaRecord[]
		try {
			db.pragma("query_only = ON")
			const table = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='assets'").get()
			records = table
				? (db.prepare("SELECT * FROM assets ORDER BY id").all() as Record<string, unknown>[]).map(
						legacyMediaRecord,
					)
				: []
		} finally {
			db.close()
		}
		const directory = join(userDir, "assets")
		assertRealDirectory(directory)
		const marker = join(userDir, ".media-migration-complete.json")
		// Once cut over, absent sidecars may represent intentional deletion. Never re-import them.
		if (!options.verify && existsSync(marker)) {
			report.push({
				user: entry.name,
				records: records.length,
				migrated: 0,
				preserved: records.length,
				status: "already-migrated",
			})
			continue
		}
		let migrated = 0,
			preserved = 0
		for (const record of records) {
			const path = join(directory, `${record.id}.meta.json`)
			const present = lstatSync(path, { throwIfNoEntry: false })
			if (options.verify) {
				for (const file of [path, `${path}.bak`]) {
					if (!isDeepStrictEqual(readMediaRecordFile(file, record.id), record))
						throw new Error(`Media migration mismatch for ${entry.name}/${record.id}: ${file}`)
					if ((lstatSync(file).mode & 0o777) !== 0o600)
						throw new Error(`Media metadata must be private: ${file}`)
				}
				preserved++
				continue
			}
			if (present) {
				preserved++
				// Resume an interrupted initial publication without changing existing metadata.
				if (
					!options.dryRun &&
					isDeepStrictEqual(readMediaRecordFile(path, record.id), record) &&
					!lstatSync(`${path}.bak`, { throwIfNoEntry: false })
				)
					writeAtomicFile(`${path}.bak`, JSON.stringify(record, null, 2) + "\n", true)
				continue
			}
			const backup = `${path}.bak`
			if (
				lstatSync(backup, { throwIfNoEntry: false }) &&
				!isDeepStrictEqual(readMediaRecordFile(backup, record.id), record)
			) {
				preserved++
				continue
			}
			if (!options.dryRun) {
				const text = JSON.stringify(record, null, 2) + "\n"
				if (!existsSync(backup)) writeAtomicFile(backup, text, true)
				writeAtomicFile(path, text, true)
			}
			migrated++
		}
		if (!options.dryRun && !options.verify) {
			// Write completion only after every record was compared, including preserved destinations.
			for (const record of records) {
				for (const suffix of ["", ".bak"]) {
					if (
						!isDeepStrictEqual(
							readMediaRecordFile(join(directory, `${record.id}.meta.json${suffix}`), record.id),
							record,
						)
					)
						throw new Error(
							`Existing media differs for ${entry.name}/${record.id}; preserved without overwrite. Review before cutover.`,
						)
				}
			}
			writeAtomicFile(
				marker,
				JSON.stringify({ version: 1, records: records.length, migratedAt: Date.now() }) + "\n",
				true,
			)
		}
		report.push({
			user: entry.name,
			records: records.length,
			migrated,
			preserved,
			status: options.verify ? "verified" : options.dryRun ? "dry-run" : "migrated",
		})
	}
	return report
}
