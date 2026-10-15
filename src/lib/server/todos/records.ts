import { normalizeDueAt } from "./validation.ts"
import { randomUUID } from "node:crypto"
import { constants, closeSync, fstatSync, openSync, readFileSync, lstatSync, chmodSync, linkSync } from "node:fs"
import { dirname, join } from "node:path"
import { assertRealDirectory, writeAtomicFile } from "../files/atomic.ts"
import type { TodoItem } from "./types.ts"

export interface TodoRecord extends TodoItem {
	revision: number
	successorId: number | null
	dependentIds: number[]
}
export interface TodoState {
	revision: number
	nextId: number
	sortHighWater: number
	migrationFingerprint?: string
	migrationComplete?: boolean
}
export const isObject = (v: unknown): v is Record<string, unknown> =>
	Boolean(v) && typeof v === "object" && !Array.isArray(v)
export const finite = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v)
export const positiveId = (v: unknown): v is number => Number.isSafeInteger(v) && (v as number) > 0
const nullableId = (v: unknown) => v === null || positiveId(v)
const nullableTime = (v: unknown) => v === null || finite(v)
export function parseTodo(value: unknown): TodoRecord {
	if (
		!isObject(value) ||
		!positiveId(value.id) ||
		!Number.isSafeInteger(value.revision) ||
		(value.revision as number) < 0 ||
		typeof value.title !== "string" ||
		!value.title.trim() ||
		typeof value.description !== "string" ||
		typeof value.done !== "boolean" ||
		!["low", "normal", "high", "urgent"].includes(value.priority as string) ||
		!Array.isArray(value.tags) ||
		!value.tags.every((v) => typeof v === "string") ||
		!Array.isArray(value.dependencyIds) ||
		!value.dependencyIds.every(positiveId) ||
		new Set(value.dependencyIds).size !== value.dependencyIds.length ||
		value.dependencyIds.includes(value.id) ||
		!Array.isArray(value.dependentIds) ||
		!value.dependentIds.every(positiveId) ||
		new Set(value.dependentIds).size !== value.dependentIds.length ||
		value.dependentIds.includes(value.id) ||
		!(value.dueAt === null || isObject(value.dueAt)) ||
		!isObject(value.metadata) ||
		!finite(value.sortOrder) ||
		!finite(value.createdAt) ||
		!finite(value.updatedAt) ||
		!nullableTime(value.completedAt) ||
		!nullableTime(value.archivedAt) ||
		!(value.recurrence === null || isObject(value.recurrence)) ||
		!(value.recurrenceSeriesId === null || typeof value.recurrenceSeriesId === "string") ||
		!nullableId(value.recurrenceParentId) ||
		!Number.isSafeInteger(value.recurrenceIndex) ||
		(value.recurrenceIndex as number) < 0 ||
		!nullableId(value.successorId)
	)
		throw new Error("Invalid todo record")
	if (value.dueAt !== null) normalizeDueAt(value.dueAt)
	if (value.archivedAt !== null) {
		const year = new Date(value.archivedAt).getUTCFullYear()
		if (!Number.isFinite(year) || year < 1 || year > 9999) throw new Error("Invalid todo archive timestamp")
	}
	if (
		value.recurrence !== null &&
		(value.recurrence["@type"] !== "RecurrenceRule" ||
			!["yearly", "monthly", "weekly", "daily", "hourly", "minutely", "secondly"].includes(
				value.recurrence.frequency as string,
			))
	)
		throw new Error("Invalid todo recurrence")
	return structuredClone(value as unknown as TodoRecord)
}
export function parseState(value: unknown): TodoState {
	if (
		!isObject(value) ||
		!positiveId(value.nextId) ||
		!finite(value.sortHighWater) ||
		!Number.isSafeInteger(value.revision) ||
		(value.revision as number) < 0
	)
		throw new Error("Invalid todo allocation state; restore it before creating tasks")
	return value as unknown as TodoState
}
export function todoRelativePath(item: TodoItem): string {
	return item.archivedAt === null
		? `active/${item.id}.json`
		: `archived/${String(new Date(item.archivedAt).getUTCFullYear()).padStart(4, "0")}/${item.id}.json`
}
export function readTodoJson<T>(path: string, parse: (value: unknown) => T): T {
	assertRealDirectory(dirname(path))
	const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
	try {
		if (!fstatSync(fd).isFile()) throw new Error("Todo records must be regular files")
		let value: unknown
		try {
			value = JSON.parse(readFileSync(fd, "utf8"))
		} catch {
			throw new Error("Unreadable todo JSON")
		}
		return parse(value)
	} finally {
		closeSync(fd)
	}
}
export function preserveTodoDamage<T>(path: string, parse: (value: unknown) => T): void {
	assertRealDirectory(dirname(path))
	try {
		readTodoJson(path, parse)
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return
		const stat = lstatSync(path)
		if (!stat.isFile() || stat.isSymbolicLink())
			throw new Error("Todo records must be regular files", { cause: error })
		chmodSync(path, 0o600)
		linkSync(path, `${path}.${randomUUID()}.damaged`)
	}
}
/** Domain-local recovery cache; archived searches cannot retain the whole archive. */
export class TodoRecords {
	readonly root: string
	private cache = new Map<string, { revision: number }>()
	constructor(root: string) {
		this.root = root
	}
	read<T extends { revision: number }>(relative: string, parse: (value: unknown) => T): T {
		const path = join(this.root, relative)
		let primary: T | undefined, backup: T | undefined
		try {
			primary = readTodoJson(path, parse)
		} catch {
			/* Try recovery copies. */
		}
		try {
			backup = readTodoJson(path + ".bak", parse)
		} catch {
			/* Keep last good state. */
		}
		let value = primary ?? backup
		if (backup && value && backup.revision > value.revision) value = backup
		const previous = this.cache.get(relative) as T | undefined
		if (previous && (!value || previous.revision > value.revision)) value = previous
		if (!value) throw new Error(`Todo record unavailable: ${relative}`)
		this.remember(relative, value)
		return structuredClone(value)
	}
	write<T extends { revision: number }>(relative: string, value: T, parse: (value: unknown) => T): boolean {
		const path = join(this.root, relative),
			next = parse(value),
			text = JSON.stringify(next, null, 2) + "\n"
		preserveTodoDamage(path, parse)
		preserveTodoDamage(path + ".bak", parse)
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
			console.warn(`Todo record ${relative} was applied to a recovery copy; redundant save is incomplete.`)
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
