import { randomUUID } from "node:crypto"
import { constants, chmodSync, closeSync, fstatSync, linkSync, lstatSync, openSync, readFileSync } from "node:fs"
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

const lastGood = new Map<string, ClaraStatus>()
const warned = new Set<string>()
const missing = (error: unknown) => (error as NodeJS.ErrnoException)?.code === "ENOENT"

/** Recovery leaves files intact and always retries the primary on the next read. */
export function readStatusRecord(root: string): ClaraStatus {
	const path = statusPath(root)
	try {
		const status = readStatusFile(path)
		lastGood.set(path, status)
		warned.delete(path)
		return { ...status }
	} catch (primaryError) {
		let recovered = lastGood.get(path)
		let fresh = false
		try {
			const backup = readStatusFile(`${path}.bak`)
			recovered ??= backup
			lastGood.set(path, recovered)
		} catch (backupError) {
			fresh = missing(primaryError) && missing(backupError)
		}
		if (!fresh && !warned.has(path)) {
			console.warn(
				`Shared status unavailable at ${path}; using ${recovered ? "last-good status" : "empty status"}. Files are retained for repair.`,
			)
			warned.add(path)
		}
		return { ...(recovered ?? EMPTY_STATUS) }
	}
}

export class StatusPublishedError extends Error {
	constructor(cause: unknown) {
		super("Status was applied, but saving did not finish. Please retry.", { cause })
	}
}

/** Keep damaged regular files before an explicit update repairs them. */
function preserveDamage(path: string): void {
	try {
		readStatusFile(path)
	} catch (error) {
		if (missing(error)) return
		const info = lstatSync(path)
		if (!info.isFile() || info.isSymbolicLink())
			throw new Error("Shared status must be a regular file", { cause: error })
		chmodSync(path, 0o600)
		linkSync(path, `${path}.${randomUUID()}.damaged`)
	}
}

/** No await gap: app status updates execute in order within the owning Core process. */
export function writeStatusRecord(root: string, status: ClaraStatus): void {
	const path = statusPath(root)
	const text = JSON.stringify(status, null, 2) + "\n"
	const next = parseStatus(text)
	const previous = readStatusRecord(root)
	const initial = !lastGood.has(path)
	if (initial && (lstatSync(path, { throwIfNoEntry: false }) || lstatSync(`${path}.bak`, { throwIfNoEntry: false })))
		throw new Error("No readable saved status; restore status.json or status.json.bak before updating")
	preserveDamage(path)
	preserveDamage(`${path}.bak`)
	let published = false
	const applied = () => {
		published = true
		lastGood.set(path, next)
		warned.delete(path)
	}
	try {
		// A first backup is immediately readable if primary publication fails.
		writeAtomicFile(
			`${path}.bak`,
			JSON.stringify(initial ? next : previous, null, 2) + "\n",
			false,
			initial ? applied : undefined,
		)
		writeAtomicFile(path, text, false, applied)
	} catch (error) {
		if (published) throw new StatusPublishedError(error)
		throw error
	}
}
