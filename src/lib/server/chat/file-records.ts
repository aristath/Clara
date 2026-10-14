import { assertRealDirectory, writeAtomicFile } from "../files/atomic.ts"
import { constants, closeSync, existsSync, lstatSync, openSync, readFileSync } from "node:fs"
import { dirname } from "node:path"

/** Small runtime records complement the Markdown transcript; no database or query adapter. */
export function readChatRecord<T>(path: string): T | null {
	assertChatDirectory(dirname(path))
	if (!existsSync(path)) return null
	if (!lstatSync(path).isFile() || lstatSync(path).isSymbolicLink())
		throw new Error("Chat records must be regular files")
	const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW)
	try {
		return JSON.parse(readFileSync(fd, "utf8")) as T
	} finally {
		closeSync(fd)
	}
}

export function writeChatRecord(path: string, value: unknown): void {
	writeAtomicFile(path, JSON.stringify(value) + "\n")
}

export const assertChatDirectory = assertRealDirectory
