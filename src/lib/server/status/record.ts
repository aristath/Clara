import { constants, closeSync, fstatSync, openSync, readFileSync } from "node:fs"
import { dirname, join } from "node:path"
import type { ClaraStatus } from "@clara/shared"
import { assertRealDirectory, writeAtomicFile } from "../files/atomic.ts"

export const EMPTY_STATUS: ClaraStatus = { text: "", updatedAt: 0 }

export function statusPath(root: string): string {
	return join(root, "shared", "status.json")
}

export function parseStatus(text: string): ClaraStatus {
	let value: unknown
	try {
		value = JSON.parse(text)
	} catch {
		throw new Error("Shared status must be valid JSON")
	}
	if (
		!value ||
		typeof value !== "object" ||
		Array.isArray(value) ||
		!("text" in value) ||
		typeof value.text !== "string" ||
		!("updatedAt" in value) ||
		typeof value.updatedAt !== "number" ||
		!Number.isFinite(value.updatedAt)
	)
		throw new Error("Shared status requires text and a finite updatedAt timestamp")
	return { text: value.text, updatedAt: value.updatedAt }
}

export function readStatusFile(path: string): ClaraStatus {
	assertRealDirectory(dirname(path))
	const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
	try {
		if (!fstatSync(fd).isFile()) throw new Error("Shared status must be a regular file")
		return parseStatus(readFileSync(fd, "utf8"))
	} finally {
		closeSync(fd)
	}
}

export function readStatusRecord(root: string): ClaraStatus {
	try {
		return readStatusFile(statusPath(root))
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return { ...EMPTY_STATUS }
		throw error
	}
}

export class StatusPublishedError extends Error {
	constructor(cause: unknown) {
		super("Status was applied, but saving did not finish. Please retry.", { cause })
	}
}

export function writeStatusRecord(root: string, status: ClaraStatus): void {
	const text = JSON.stringify(status, null, 2) + "\n"
	parseStatus(text)
	let published = false
	try {
		writeAtomicFile(statusPath(root), text, false, () => {
			published = true
		})
	} catch (error) {
		if (published) throw new StatusPublishedError(error)
		throw error
	}
}
