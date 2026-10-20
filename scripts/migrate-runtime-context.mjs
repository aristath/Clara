// Run with Node >=22.7: node --experimental-transform-types scripts/migrate-runtime-context.mjs ROOT [--apply BACKUP_DIRECTORY]
// ROOT is ~/.clara. Stop Core after it is idle before applying; previews never write.
import { createHash } from "node:crypto"
import { existsSync, readdirSync, readFileSync, mkdirSync, writeFileSync, lstatSync } from "node:fs"
import { join, resolve, relative } from "node:path"
import { writeAtomicFile } from "../src/lib/server/files/atomic.ts"
import { parseMarkdownChat } from "../src/lib/server/chat/markdown.ts"
import { readCompactRecord, writeCompactRecord } from "../src/lib/server/chat/compact-view.ts"
const [rootArgument, flag, backupArgument] = process.argv.slice(2)
if (!rootArgument || (flag && (flag !== "--apply" || !backupArgument)))
	throw new Error("Usage: ROOT [--apply NEW_BACKUP_DIRECTORY]")
const root = resolve(rootArgument),
	apply = flag === "--apply"
const hash = (bytes) => createHash("sha256").update(bytes).digest("hex")
const regular = (path) => {
	const stat = lstatSync(path)
	if (!stat.isFile() || stat.isSymbolicLink()) throw new Error(`Not a regular file: ${path}`)
	return readFileSync(path)
}
const changes = [],
	sources = new Map(),
	counts = { chats: 0, current: 0, stale: 0, migrated: 0, recipes: 0 }
for (const profile of readdirSync(join(root, "users"), { withFileTypes: true })) {
	if (!profile.isDirectory()) continue
	const directory = join(root, "users", profile.name, "chats")
	if (!existsSync(directory)) continue
	for (const filename of readdirSync(directory)) {
		if (!filename.endsWith(".md")) continue
		const path = join(directory, filename),
			bytes = regular(path),
			chat = parseMarkdownChat(bytes.toString())
		counts.chats++
		for (const message of chat.messages) {
			const cache = join(directory, ".compact", chat.metadata.id, `${message.id}.json`)
			if (!existsSync(cache)) continue
			const original = regular(cache),
				old = JSON.parse(original.toString())
			if (old.version === 4) {
				counts.current++
				continue
			}
			const record = readCompactRecord(directory, chat.metadata.id, message)
			if (!record) {
				counts.stale++
				continue
			}
			if (old.version !== 3) throw new Error("Unexpected cache version")
			if (
				JSON.stringify(old.segments.filter((s) => s.type === "text")) !==
				JSON.stringify(record.segments.filter((s) => s.type === "text"))
			)
				throw new Error("Migration changed a summary")
			sources.set(path, bytes)
			changes.push({ path: cache, original, record, directory, sessionId: chat.metadata.id, sourcePath: path })
		}
	}
}
// Only update the obsolete receipt sentence; preserve Clara's custom recipe fields and wording.
const recipeChanges = []
const recipePath = join(root, "shortcodes", "remember.json")
if (existsSync(recipePath)) {
	const original = regular(recipePath)
	const recipe = JSON.parse(original.toString())
	const previous = "<remember> ✓ means saved; pending means unfinished; failed means it was not confirmed saved."
	if (typeof recipe.usage === "string" && recipe.usage.includes(previous)) {
		const next = {
			...recipe,
			usage: recipe.usage.replace(
				previous,
				"A runtime receipt named remember with status completed means saved; pending means unfinished; failed means it was not confirmed saved.",
			),
		}
		recipeChanges.push({ path: recipePath, original, next })
	}
}

if (apply) {
	const backup = resolve(backupArgument)
	if (backup === root || backup.startsWith(root + "/")) throw new Error("Backup must be outside the data root")
	mkdirSync(backup, { mode: 0o700 }) // Exclusive directory: never replace an earlier backup.
	const manifest = { root, created_at: new Date().toISOString(), files: [] }
	for (const [path, bytes] of [
		...sources,
		...changes.map((c) => [c.path, c.original]),
		...recipeChanges.map((c) => [c.path, c.original]),
	]) {
		const destination = join(backup, relative(root, path))
		mkdirSync(resolve(destination, ".."), { recursive: true, mode: 0o700 })
		writeFileSync(destination, bytes, { flag: "wx", mode: 0o600 })
		manifest.files.push({ path: relative(root, path), sha256: hash(bytes) })
	}
	writeFileSync(join(backup, "manifest.json"), JSON.stringify(manifest, null, 2) + "\n", { flag: "wx", mode: 0o600 })
	// Check each canonical file once before and after the batch. Cache hashes still
	// guard every replacement; old hashes can never hide an edited source at read time.
	for (const [path, bytes] of sources)
		if (hash(regular(path)) !== hash(bytes)) throw new Error("Source changed; stop Core before applying")
	for (const change of changes) {
		if (hash(regular(change.path)) !== hash(change.original))
			throw new Error("Cache changed; stop Core before applying")
		writeCompactRecord(change.directory, change.sessionId, change.record)
		const persisted = JSON.parse(regular(change.path).toString())
		if (JSON.stringify(persisted) !== JSON.stringify(change.record))
			throw new Error("Migration verification failed")
		counts.migrated++
	}
	for (const change of recipeChanges) {
		if (hash(regular(change.path)) !== hash(change.original))
			throw new Error("Recipe changed while applying migration")
		const history = join(root, "shortcodes", ".history", "remember", hash(change.original) + ".json")
		mkdirSync(resolve(history, ".."), { recursive: true, mode: 0o700 })
		if (!existsSync(history)) writeFileSync(history, change.original, { flag: "wx", mode: 0o600 })
		else if (hash(regular(history)) !== hash(change.original)) throw new Error("Recipe history mismatch")
		writeAtomicFile(change.path, JSON.stringify(change.next, null, 2) + "\n")
		if (JSON.stringify(JSON.parse(regular(change.path).toString())) !== JSON.stringify(change.next))
			throw new Error("Recipe verification failed")
		counts.recipes++
	}

	for (const [path, bytes] of sources) if (hash(regular(path)) !== hash(bytes)) throw new Error("Chat source changed")
	writeFileSync(join(backup, "completed.json"), JSON.stringify(counts) + "\n", { flag: "wx", mode: 0o600 })
}
console.log(
	JSON.stringify({ ...counts, eligible: changes.length + recipeChanges.length, apply, source_chats_unchanged: true }),
)
