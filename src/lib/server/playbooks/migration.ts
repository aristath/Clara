import {
	existsSync,
	mkdirSync,
	readdirSync,
	renameSync,
	statSync,
	lstatSync,
	readlinkSync,
	symlinkSync,
	rmdirSync,
} from "node:fs"
import { dirname, join, basename } from "node:path"

/** Move the former definition tree without overwriting existing playbooks or artifacts. */
export function migrateLegacyPlaybooks(playbooksDir: string): void {
	const legacyDir = join(dirname(playbooksDir), "tasks")
	if (
		legacyDir !== playbooksDir &&
		existsSync(legacyDir) &&
		!(lstatSync(legacyDir).isSymbolicLink() && readlinkSync(legacyDir) === basename(playbooksDir))
	) {
		if (!existsSync(playbooksDir)) renameSync(legacyDir, playbooksDir)
		else {
			assertMergeable(legacyDir, playbooksDir)
			moveEntries(legacyDir, playbooksDir)
			removeEmptyDirectories(legacyDir)
		}
		// Saved outputs may contain absolute former artifact paths.
		symlinkSync(basename(playbooksDir), legacyDir, "dir")
	}
	if (!existsSync(playbooksDir)) return
	for (const entry of readdirSync(playbooksDir, { withFileTypes: true })) {
		if (!entry.isDirectory() || entry.name === "artifacts") continue
		const dir = join(playbooksDir, entry.name)
		if (!existsSync(join(dir, "task.js"))) continue
		const pairs = [
			["task.js", "playbook.js"],
			["task.json", "playbook.json"],
		]
		for (const [oldName, newName] of pairs)
			if (existsSync(join(dir, oldName)) && existsSync(join(dir, newName)))
				throw new Error(`Cannot migrate ${join(dir, oldName)}: ${join(dir, newName)} already exists`)
		for (const [oldName, newName] of pairs) {
			const oldPath = join(dir, oldName),
				newPath = join(dir, newName)
			if (!existsSync(oldPath)) continue
			if (existsSync(newPath)) throw new Error(`Cannot migrate ${oldPath}: ${newPath} already exists`)
			renameSync(oldPath, newPath)
		}
	}
}
function moveEntries(source: string, destination: string): void {
	mkdirSync(destination, { recursive: true })
	for (const entry of readdirSync(source, { withFileTypes: true })) {
		const from = join(source, entry.name),
			to = join(destination, entry.name)
		if (!existsSync(to)) renameSync(from, to)
		else if (entry.isDirectory() && statSync(to).isDirectory()) moveEntries(from, to)
		else throw new Error(`Cannot migrate ${from}: ${to} already exists`)
	}
}

function assertMergeable(source: string, destination: string): void {
	for (const entry of readdirSync(source, { withFileTypes: true })) {
		const from = join(source, entry.name),
			to = join(destination, entry.name)
		if (!existsSync(to)) continue
		if (entry.isDirectory() && statSync(to).isDirectory()) {
			// Distinct entry-point names still represent the same definition ID.
			if (existsSync(join(from, "task.js")) && existsSync(join(to, "playbook.js")))
				throw new Error(`Cannot migrate ${from}: ${to} already exists`)
			assertMergeable(from, to)
		} else throw new Error(`Cannot migrate ${from}: ${to} already exists`)
	}
}

function removeEmptyDirectories(dir: string): void {
	for (const entry of readdirSync(dir, { withFileTypes: true }))
		if (entry.isDirectory()) removeEmptyDirectories(join(dir, entry.name))
	rmdirSync(dir)
}
