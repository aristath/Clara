import { constants, closeSync, fstatSync, openSync, readFileSync } from "node:fs"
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
}
import { finiteNumber as finite, isRecord as isObject, positiveId } from "../records.ts"

export { finite, isObject, positiveId }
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
		(value.revision as number) < 0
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
/** Records are read from and atomically written to their canonical files. */
export class EventRecords {
	constructor(readonly root: string) {}
	read<T extends { revision: number }>(relative: string, parse: (value: unknown) => T): T {
		return readEventJson(join(this.root, relative), parse)
	}
	write<T extends { revision: number }>(relative: string, value: T, parse: (value: unknown) => T): boolean {
		const next = parse(value)
		let published = false
		try {
			writeAtomicFile(join(this.root, relative), JSON.stringify(next, null, 2) + "\n", false, () => {
				published = true
			})
			return true
		} catch (error) {
			if (!published) throw error
			console.warn(`Event record ${relative} was applied; its final directory flush will retry.`)
			return false
		}
	}
}
