import { constants, closeSync, fstatSync, openSync, readFileSync } from "node:fs"
import { dirname } from "node:path"
import { assertRealDirectory } from "../files/atomic.ts"
import { type EventItem } from "./model.ts"

export interface EventRecord extends EventItem {
	revision: number
	createdAt: number
	updatedAt: number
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
