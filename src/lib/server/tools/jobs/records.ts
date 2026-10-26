import { randomUUID } from "node:crypto"
import { constants, openSync, closeSync, fstatSync, readFileSync, lstatSync, linkSync, chmodSync } from "node:fs"
import { isDeepStrictEqual } from "node:util"
import { dirname } from "node:path"
import { assertRealDirectory, writeAtomicFile } from "../../files/atomic.ts"
import type { JobRecord, JobAllocation } from "./model.ts"

export class JobStorageError extends Error {}

export const object = (value: unknown): value is Record<string, unknown> =>
	Boolean(value) && typeof value === "object" && !Array.isArray(value)
export const integer = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0
export const jobId = (value: unknown): value is string =>
	typeof value === "string" && /^[a-zA-Z0-9_-]{1,200}$/.test(value)
const strings = (value: unknown): value is string[] => Array.isArray(value) && value.every((v) => typeof v === "string")
export function parseJob(value: unknown): JobRecord {
	if (
		!object(value) ||
		!jobId(value.id) ||
		!integer(value.revision) ||
		!integer(value.order) ||
		value.order < 1 ||
		typeof value.callKey !== "string" ||
		typeof value.callId !== "string" ||
		typeof value.name !== "string" ||
		!["async", "wait"].includes(value.mode as string) ||
		!object(value.owner) ||
		typeof value.owner.userId !== "string" ||
		typeof value.owner.runId !== "string" ||
		typeof value.owner.workspace !== "string" ||
		!strings(value.resources) ||
		!strings(value.dependencies) ||
		!value.dependencies.every(jobId) ||
		!["queued", "running", "pending", "succeeded", "failed", "cancelled", "unknown"].includes(
			value.status as string,
		) ||
		!Array.isArray(value.external) ||
		!value.external.every((v) => object(v) && typeof v.kind === "string" && typeof v.id === "string") ||
		!integer(value.createdAt) ||
		!integer(value.updatedAt) ||
		!(value.deliveredAt === null || integer(value.deliveredAt)) ||
		!(value.resultRevision === null || integer(value.resultRevision)) ||
		!object(value.summary) ||
		typeof value.summary.argumentsPreview !== "string" ||
		!strings(value.summary.assetIds) ||
		!Array.isArray(value.summary.artifacts) ||
		!(value.callOutcomeIds === undefined || (strings(value.callOutcomeIds) && value.callOutcomeIds.every(jobId))) ||
		!(value.cancelRequested === undefined || typeof value.cancelRequested === "boolean") ||
		!["outcomePreview", "filename", "path"].every(
			(key) =>
				value.summary &&
				object(value.summary) &&
				(value.summary[key] === null || typeof value.summary[key] === "string"),
		) ||
		!(value.summary.ok === null || typeof value.summary.ok === "boolean") ||
		!(
			value.event === null ||
			(object(value.event) &&
				integer(value.event.id) &&
				value.event.jobId === value.id &&
				typeof value.event.sessionId === "string" &&
				["failure", "resume"].includes(value.event.kind as string) &&
				["queued", "running", "done"].includes(value.event.status as string) &&
				integer(value.event.attempts) &&
				integer(value.event.createdAt) &&
				integer(value.event.nextAttemptAt) &&
				(value.event.runId === null || typeof value.event.runId === "string"))
		)
	)
		throw new Error("Invalid tool job record")
	return structuredClone(value as unknown as JobRecord)
}
export function parseAllocation(value: unknown): JobAllocation {
	if (
		!object(value) ||
		!integer(value.revision) ||
		!integer(value.nextOrder) ||
		value.nextOrder < 1 ||
		!integer(value.nextEventId) ||
		value.nextEventId < 1 ||
		(value.migrationFingerprint !== undefined &&
			(typeof value.migrationFingerprint !== "string" || !/^[a-f0-9]{64}$/.test(value.migrationFingerprint))) ||
		(value.migrationComplete !== undefined && typeof value.migrationComplete !== "boolean")
	)
		throw new Error("Invalid tool job allocation state")
	return structuredClone(value as unknown as JobAllocation)
}
export interface Payload {
	revision: number
	value: unknown
}
export function parsePayload(value: unknown): Payload {
	if (!object(value) || !integer(value.revision) || !("value" in value)) throw new Error("Invalid tool job payload")
	return value as unknown as Payload
}
export function readJobJson<T>(path: string, parse: (value: unknown) => T): T {
	assertRealDirectory(dirname(path))
	const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
	try {
		if (!fstatSync(fd).isFile()) throw new Error("Tool job records must be regular files")
		return parse(JSON.parse(readFileSync(fd, "utf8")))
	} finally {
		closeSync(fd)
	}
}
function preserveDamage<T>(path: string, parse: (value: unknown) => T): void {
	try {
		readJobJson(path, parse)
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return
		const stat = lstatSync(path)
		if (!stat.isFile() || stat.isSymbolicLink()) throw error
		chmodSync(path, 0o600)
		linkSync(path, `${path}.${randomUUID()}.damaged`)
	}
}
/** Redundant current copies, not historical snapshots. Only the job domain uses these helpers. */
export function writeJobJson<T>(path: string, value: T, parse: (value: unknown) => T): boolean {
	const text = JSON.stringify(parse(value)) + "\n"
	let saved = false
	for (const copy of [path + ".bak", path]) {
		try {
			preserveDamage(copy, parse)
			writeAtomicFile(copy, text)
			saved = true
		} catch (error) {
			if (!saved) throw new JobStorageError("Tool job save unavailable", { cause: error })
			return false
		}
	}
	return true
}
export function readJobCopies<T extends { revision: number }>(
	path: string,
	parse: (value: unknown) => T,
	repair = true,
): T {
	const copies: T[] = []
	for (const copy of [path, path + ".bak"]) {
		try {
			copies.push(readJobJson(copy, parse))
		} catch {
			/* Try the other current copy. */
		}
	}
	if (!copies.length) throw new JobStorageError(`Tool job record unavailable: ${path}`)
	copies.sort((a, b) => b.revision - a.revision)
	const latest = copies[0]
	if (copies.length === 2 && copies[1].revision === latest.revision && !isDeepStrictEqual(copies[1], latest))
		throw new JobStorageError(`Conflicting tool job copies: ${path}`)
	if (repair && (copies.length !== 2 || copies[1].revision !== latest.revision)) {
		try {
			writeJobJson(path, latest, parse)
		} catch {
			/* Readable now; access/recovery will retry repair. */
		}
	}
	return structuredClone(latest)
}
