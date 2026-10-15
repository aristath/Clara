import { randomUUID } from "node:crypto"
import { constants, closeSync, fstatSync, openSync, readFileSync, lstatSync, chmodSync, linkSync } from "node:fs"
import { dirname, join } from "node:path"
import { assertRealDirectory, writeAtomicFile } from "../files/atomic.ts"
import { normalizeEventInput, type EventItem } from "./model.ts"

export interface EventRecord extends EventItem {
	revision: number
	createdAt: number
	updatedAt: number
}
export interface EventState {
	revision: number
	nextId: number
	migrationFingerprint?: string
	migrationComplete?: boolean
}
export const isObject = (v: unknown): v is Record<string, unknown> =>
	Boolean(v) && typeof v === "object" && !Array.isArray(v)
export const finite = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v)
export const positiveId = (v: unknown): v is number => Number.isSafeInteger(v) && (v as number) > 0
export function parseEvent(value: unknown): EventRecord {
	if (
		!isObject(value) ||
		!positiveId(value.id) ||
		!Number.isSafeInteger(value.revision) ||
		(value.revision as number) < 0 ||
		typeof value.title !== "string" ||
		!value.title.trim() ||
		typeof value.description !== "string" ||
		typeof value.allDay !== "boolean" ||
		!isObject(value.metadata) ||
		!isObject(value.at) ||
		typeof value.duration !== "string" ||
		!(value.recurrence === null || isObject(value.recurrence)) ||
		!finite(value.createdAt) ||
		!finite(value.updatedAt)
	)
		throw new Error("Invalid event record")
	normalizeEventInput(value as unknown as EventRecord)
	return structuredClone(value as unknown as EventRecord)
}
export function parseState(value: unknown): EventState {
	if (
		!isObject(value) ||
		!positiveId(value.nextId) ||
		!Number.isSafeInteger(value.revision) ||
		(value.revision as number) < 0 ||
		(value.migrationComplete !== undefined && typeof value.migrationComplete !== "boolean") ||
		(value.migrationFingerprint !== undefined &&
			(typeof value.migrationFingerprint !== "string" || !/^[a-f0-9]{64}$/.test(value.migrationFingerprint)))
	)
		throw new Error("Invalid event allocation state; restore it before creating events")
	return structuredClone(value as unknown as EventState)
}
export function eventRelativePath(id: number): string {
	if (!positiveId(id)) throw new Error("id must be a positive safe integer")
	return `items/${String(Math.floor(id / 1000)).padStart(4, "0")}/${id}.json`
}

export function readEventJson<T>(path: string, parse: (value: unknown) => T): T {
	assertRealDirectory(dirname(path))
	const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
	try {
		if (!fstatSync(fd).isFile()) throw new Error("Event records must be regular files")
		let value: unknown
		try {
			value = JSON.parse(readFileSync(fd, "utf8"))
		} catch {
			throw new Error("Unreadable event JSON")
		}
		return parse(value)
	} finally {
		closeSync(fd)
	}
}
export function preserveEventDamage<T>(path: string, parse: (value: unknown) => T): void {
	assertRealDirectory(dirname(path))
	try {
		readEventJson(path, parse)
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return
		const stat = lstatSync(path)
		if (!stat.isFile() || stat.isSymbolicLink())
			throw new Error("Event records must be regular files", { cause: error })
		chmodSync(path, 0o600)
		linkSync(path, `${path}.${randomUUID()}.damaged`)
	}
}
/** Bounded domain-local recovery cache, separate from the rebuildable query index. */
export class EventRecords {
	readonly root: string
	readonly degraded = new Set<string>()
	private cache = new Map<string, { revision: number }>()
	constructor(root: string) {
		this.root = root
	}
	read<T extends { revision: number }>(relative: string, parse: (value: unknown) => T): T {
		const path = join(this.root, relative)
		let primary: T | undefined, backup: T | undefined
		try {
			primary = readEventJson(path, parse)
		} catch {
			/* Try recovery copies. */
		}
		try {
			backup = readEventJson(path + ".bak", parse)
		} catch {
			/* Keep last good state. */
		}
		if (!primary && !backup) this.degraded.add(relative)
		else this.degraded.delete(relative)
		let value = primary ?? backup
		if (backup && value && backup.revision > value.revision) value = backup
		const previous = this.cache.get(relative) as T | undefined
		if (previous && (!value || previous.revision > value.revision)) value = previous
		if (!value) throw new Error(`Event record unavailable: ${relative}`)
		this.remember(relative, value)
		return structuredClone(value)
	}
	write<T extends { revision: number }>(relative: string, value: T, parse: (value: unknown) => T): boolean {
		const path = join(this.root, relative),
			next = parse(value),
			text = JSON.stringify(next, null, 2) + "\n"
		preserveEventDamage(path, parse)
		preserveEventDamage(path + ".bak", parse)
		let published = false
		const applied = () => {
			published = true
			this.remember(relative, next)
		}
		try {
			writeAtomicFile(path + ".bak", text, false, applied)
			writeAtomicFile(path, text, false, applied)
			return true
		} catch (error) {
			if (!published) throw error
			console.warn(`Event record ${relative} was applied to a recovery copy; redundant save is incomplete.`)
			return false
		}
	}
	forget(relative: string): void {
		this.cache.delete(relative)
	}
	clear(): void {
		this.cache.clear()
	}
	private remember(relative: string, value: { revision: number }) {
		this.cache.delete(relative)
		this.cache.set(relative, structuredClone(value))
		if (this.cache.size > 256) this.cache.delete(this.cache.keys().next().value!)
	}
}
