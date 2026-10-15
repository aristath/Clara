import { createHash, randomUUID } from "node:crypto"
import { constants, openSync, closeSync, fstatSync, readFileSync, lstatSync, linkSync } from "node:fs"
import { dirname } from "node:path"
import { assertRealDirectory, writeAtomicFile } from "./atomic.ts"

export class RecordStorageError extends Error {}
export interface RecordCopy {
	revision: number
	value: unknown
	checksum: string
}
export const digest = (value: string) => createHash("sha256").update(value).digest("hex")
export const key = (id: string) => digest(id)
export function envelope(value: unknown, revision: number): RecordCopy {
	return { revision, value, checksum: digest(JSON.stringify(value)) }
}
export function readJson(path: string): unknown {
	assertRealDirectory(dirname(path))
	const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
	try {
		if (!fstatSync(fd).isFile()) throw new Error("File records must be regular files")
		return JSON.parse(readFileSync(fd, "utf8")) as unknown
	} finally {
		closeSync(fd)
	}
}
export function parseCopy(value: unknown): RecordCopy {
	const record = value as RecordCopy
	if (
		!record ||
		!Number.isSafeInteger(record.revision) ||
		record.revision < 0 ||
		!("value" in record) ||
		record.checksum !== digest(JSON.stringify(record.value))
	)
		throw new RecordStorageError("Invalid file record checksum/version")
	return record
}
export function writeCopies(path: string, record: RecordCopy): void {
	parseCopy(record)
	for (const target of [path + ".bak", path]) {
		try {
			parseCopy(readJson(target))
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
				const stat = lstatSync(target)
				if (!stat.isFile() || stat.isSymbolicLink()) throw error
				linkSync(target, `${target}.${randomUUID()}.damaged`)
			}
		}
		writeAtomicFile(target, JSON.stringify(record) + "\n")
	}
}
export function readCopies(path: string): RecordCopy {
	const copies: RecordCopy[] = []
	for (const target of [path, path + ".bak"]) {
		try {
			copies.push(parseCopy(readJson(target)))
		} catch {
			/* Try the redundant current copy. */
		}
	}
	if (!copies.length) throw new RecordStorageError(`File record unavailable: ${path}`)
	copies.sort((a, b) => b.revision - a.revision)
	if (copies.length === 2 && copies[0].revision === copies[1].revision && copies[0].checksum !== copies[1].checksum)
		throw new RecordStorageError(`Conflicting file copies: ${path}`)
	const latest = copies[0]
	if (copies.length < 2 || copies[1].revision !== latest.revision) {
		try {
			writeCopies(path, latest)
		} catch {
			/* Retain readable state; later access retries repair. */
		}
	}
	return structuredClone(latest)
}
