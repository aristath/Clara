import { randomUUID } from "node:crypto"
import {
	constants,
	closeSync,
	existsSync,
	fsyncSync,
	linkSync,
	lstatSync,
	mkdirSync,
	openSync,
	renameSync,
	rmSync,
	writeFileSync,
} from "node:fs"
import { dirname, resolve } from "node:path"

/**
 * Publish complete, flushed files. Exclusive publication never replaces an existing record.
 * onPublished runs before the directory flush confirms durability.
 */
export function writeAtomicFile(path: string, text: string, exclusive = false, onPublished?: () => void): void {
	const directory = dirname(path)
	assertRealDirectory(directory)
	mkdirSync(directory, { recursive: true, mode: 0o700 })
	const existing = lstatSync(path, { throwIfNoEntry: false })
	if (existing && (!existing.isFile() || existing.isSymbolicLink()))
		throw new Error("Runtime records must be regular files")
	const temporary = `${path}.${randomUUID()}.tmp`
	const fd = openSync(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600)
	try {
		writeFileSync(fd, text)
		fsyncSync(fd)
	} catch (error) {
		rmSync(temporary, { force: true })
		throw error
	} finally {
		closeSync(fd)
	}
	try {
		if (exclusive) linkSync(temporary, path)
		else renameSync(temporary, path)
		onPublished?.()
		const directoryFd = openSync(directory, constants.O_RDONLY | constants.O_DIRECTORY)
		try {
			fsyncSync(directoryFd)
		} finally {
			closeSync(directoryFd)
		}
	} finally {
		rmSync(temporary, { force: true })
	}
}

export function assertRealDirectory(directory: string): void {
	let current = resolve(directory)
	for (;;) {
		if (existsSync(current)) {
			const stat = lstatSync(current)
			if (!stat.isDirectory() || stat.isSymbolicLink())
				throw new Error("Each runtime directory must be a real directory, not a symlink")
		}
		const parent = dirname(current)
		if (parent === current) return
		current = parent
	}
}
