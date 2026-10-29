import { createHash } from "node:crypto"
import { constants, closeSync, fstatSync, openSync, readFileSync, readdirSync, rmSync } from "node:fs"
import { basename, join } from "node:path"
import { CLARA_DIR } from "../core/paths.ts"
import { assertRealDirectory, writeAtomicFile } from "../files/atomic.ts"

export const SUBCONSCIOUS_TOPICS_DIR = join(CLARA_DIR, "subconscious-topics")

export function validTopicName(name: unknown): name is string {
	return (
		typeof name === "string" &&
		name.endsWith(".md") &&
		!name.startsWith(".") &&
		basename(name) === name &&
		!/[\\/\0\r\n]/u.test(name)
	)
}

export function topicKey(name: string): string {
	if (!validTopicName(name)) throw new Error("A topic name must be a Markdown filename without a directory")
	return createHash("sha256").update(name).digest("hex")
}

export function topicPath(name: string, directory = SUBCONSCIOUS_TOPICS_DIR): string {
	topicKey(name)
	assertRealDirectory(directory)
	return join(directory, name)
}

export function readTopic(name: string, directory = SUBCONSCIOUS_TOPICS_DIR): string | null {
	const path = topicPath(name, directory)
	let fd: number
	try {
		fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return null
		throw error
	}
	try {
		if (!fstatSync(fd).isFile()) throw new Error("A subconscious topic must be a regular file")
		return readFileSync(fd, "utf8")
	} finally {
		closeSync(fd)
	}
}

export function listTopics(directory = SUBCONSCIOUS_TOPICS_DIR): string[] {
	assertRealDirectory(directory)
	try {
		return readdirSync(directory, { withFileTypes: true })
			.filter((entry) => entry.isFile() && validTopicName(entry.name))
			.map((entry) => entry.name)
			.sort()
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return []
		throw error
	}
}

export function writeTopic(name: string, content: string, create: boolean, directory = SUBCONSCIOUS_TOPICS_DIR): void {
	const path = topicPath(name, directory)
	if (!create && readTopic(name, directory) === null) throw new Error(`Subconscious topic '${name}' does not exist`)
	writeAtomicFile(path, content, create)
}

export function deleteTopic(name: string, directory = SUBCONSCIOUS_TOPICS_DIR): boolean {
	if (readTopic(name, directory) === null) return false
	rmSync(topicPath(name, directory))
	return true
}
