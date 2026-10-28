import { createHash } from "node:crypto"
import { constants, openSync, closeSync, fstatSync, readFileSync } from "node:fs"
import { dirname } from "node:path"
import { assertRealDirectory, writeAtomicFile } from "./atomic.ts"

export class RecordStorageError extends Error {}
export interface RecordEnvelope {
	revision: number
	value: unknown
	checksum: string
}
export const digest = (value: string) => createHash("sha256").update(value).digest("hex")
export const key = (id: string) => digest(id)
export function envelope(value: unknown, revision: number): RecordEnvelope {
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
export function parseRecord(value: unknown): RecordEnvelope {
	const record = value as RecordEnvelope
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
export function writeRecord(path: string, record: RecordEnvelope): void {
	parseRecord(record)
	writeAtomicFile(path, JSON.stringify(record) + "\n")
}
export function readRecord(path: string): RecordEnvelope {
	try {
		return parseRecord(readJson(path))
	} catch (cause) {
		throw new RecordStorageError(`File record unavailable: ${path}`, { cause })
	}
}
