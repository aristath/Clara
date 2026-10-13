import { randomUUID } from "node:crypto"
import {
	constants,
	closeSync,
	existsSync,
	fsyncSync,
	lstatSync,
	mkdirSync,
	openSync,
	readFileSync,
	renameSync,
	rmSync,
	writeFileSync,
} from "node:fs"
import { dirname, resolve } from "node:path"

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
	const directory = dirname(path)
	assertChatDirectory(directory)
	mkdirSync(directory, { recursive: true, mode: 0o700 })
	if (lstatSync(directory).isSymbolicLink()) throw new Error("Chat runtime directories cannot be symlinks")
	if (existsSync(path) && (!lstatSync(path).isFile() || lstatSync(path).isSymbolicLink()))
		throw new Error("Chat records must be regular files")
	const temporary = `${path}.${randomUUID()}.tmp`
	const fd = openSync(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600)
	try {
		writeFileSync(fd, JSON.stringify(value) + "\n")
		fsyncSync(fd)
	} catch (error) {
		rmSync(temporary, { force: true })
		throw error
	} finally {
		closeSync(fd)
	}
	try {
		renameSync(temporary, path)
		const directoryFd = openSync(directory, constants.O_RDONLY | constants.O_DIRECTORY)
		try {
			fsyncSync(directoryFd)
		} finally {
			closeSync(directoryFd)
		}
	} catch (error) {
		rmSync(temporary, { force: true })
		throw error
	}
}

export function assertChatDirectory(directory: string): void {
	let current = resolve(directory)
	for (;;) {
		if (existsSync(current)) {
			const stat = lstatSync(current)
			if (!stat.isDirectory() || stat.isSymbolicLink())
				throw new Error("Each chat runtime directory must be a real directory")
		}
		const parent = dirname(current)
		if (parent === current) break
		current = parent
	}
}
