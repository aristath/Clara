#!/usr/bin/env node
// One-time removal of obsolete recall metadata. Message bodies stay byte-identical.
import {
	readdirSync,
	readFileSync,
	writeFileSync,
	renameSync,
	rmSync,
	lstatSync,
	openSync,
	fsyncSync,
	closeSync,
} from "node:fs"
import { join } from "node:path"
import { randomUUID, createHash } from "node:crypto"
const root = process.argv[2]
if (!root) throw new Error("Usage: node scripts/remove-chat-memory-associations.mjs CLARA_DIR [--apply]")
const apply = process.argv.includes("--apply"),
	targets = []
for (const user of readdirSync(join(root, "users"), { withFileTypes: true })) {
	if (!user.isDirectory() || user.isSymbolicLink()) continue
	const chats = join(root, "users", user.name, "chats")
	let entries
	try {
		if (lstatSync(chats).isSymbolicLink()) throw new Error("Chat directories must not be symlinks")
		entries = readdirSync(chats, { withFileTypes: true })
	} catch (e) {
		if (e.code === "ENOENT") continue
		throw e
	}
	for (const file of entries) {
		if (!file.isFile() || file.isSymbolicLink() || !file.name.endsWith(".md")) continue
		const path = join(chats, file.name),
			before = readFileSync(path),
			end = before.indexOf(Buffer.from("\n---\n"), 4)
		if (before.subarray(0, 4).toString() !== "---\n" || end < 0) throw new Error("Unreadable chat header: " + path)
		const meta = JSON.parse(before.subarray(4, end).toString())
		if (!meta.meta || !Object.hasOwn(meta.meta, "related_memories")) continue
		delete meta.meta.related_memories
		targets.push(path)
		if (!apply) continue
		const body = before.subarray(end + 5),
			next = Buffer.concat([Buffer.from("---\n" + JSON.stringify(meta, null, 2) + "\n---\n"), body]),
			temp = path + "." + randomUUID() + ".tmp"
		try {
			writeFileSync(temp, next, { mode: lstatSync(path).mode & 0o777, flag: "wx" })
			const fd = openSync(temp, "r")
			try {
				fsyncSync(fd)
			} finally {
				closeSync(fd)
			}
			if (!readFileSync(path).equals(before)) throw new Error("Chat changed during cleanup: " + path)
			renameSync(temp, path)
			const directoryFd = openSync(chats, "r")
			try {
				fsyncSync(directoryFd)
			} finally {
				closeSync(directoryFd)
			}
			const saved = readFileSync(path)
			const savedEnd = saved.indexOf(Buffer.from("\n---\n"), 4)
			if (!saved.subarray(savedEnd + 5).equals(body)) throw new Error("Chat message bytes changed")
		} finally {
			rmSync(temp, { force: true })
		}
	}
}
console.log(
	JSON.stringify({
		mode: apply ? "applied" : "preview",
		chat_headers: targets.length,
		targets_sha256: createHash("sha256").update(targets.join("\n")).digest("hex"),
		message_bodies_preserved: true,
	}),
)
