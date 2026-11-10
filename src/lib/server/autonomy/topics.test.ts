import { afterEach, expect, it } from "vitest"
import {
	mkdtempSync,
	rmSync,
	readFileSync,
	readdirSync,
	symlinkSync,
	statSync,
	mkdirSync,
	writeFileSync,
} from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { deleteTopic, listTopics, readTopic, writeTopic } from "./topics.test-support"
const roots: string[] = []
const fixture = () => {
	const root = mkdtempSync(join(tmpdir(), "clara-topics-"))
	roots.push(root)
	return root
}
afterEach(() => {
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})
it("stores only exact private Markdown files and keeps creation separate from editing", () => {
	const root = fixture(),
		dir = join(root, "topics")
	expect(listTopics(dir)).toEqual([])
	expect(readTopic("garden.md", dir)).toBeNull()
	const body = "# Garden\n\nMy questions.\n\nSources I want to follow.\n"
	writeTopic("garden.md", body, true, dir)
	expect(readTopic("garden.md", dir)).toBe(body)
	expect(readFileSync(join(dir, "garden.md"), "utf8")).toBe(body)
	expect(statSync(join(dir, "garden.md")).mode & 0o777).toBe(0o600)
	expect(() => writeTopic("garden.md", "overwrite", true, dir)).toThrow()
	expect(() => writeTopic("missing.md", "", false, dir)).toThrow("does not exist")
	writeTopic("garden.md", "", false, dir)
	expect(readTopic("garden.md", dir)).toBe("")
	expect(readdirSync(dir)).toEqual(["garden.md"])
	expect(deleteTopic("garden.md", dir)).toBe(true)
	expect(deleteTopic("garden.md", dir)).toBe(false)
	expect(listTopics(dir)).toEqual([])
})
it("lists Markdown filenames and excludes directories and other files", () => {
	const dir = fixture()
	writeTopic("Outside world.md", "News", true, dir)
	writeTopic("κήπος.md", "Garden", true, dir)
	mkdirSync(join(dir, "folder.md"))
	writeFileSync(join(dir, "notes.txt"), "not a topic")
	expect(listTopics(dir)).toEqual(["Outside world.md", "κήπος.md"])
})
it("rejects traversal, symlinked files and symlinked topic directories", () => {
	const root = fixture(),
		dir = join(root, "topics"),
		outside = join(root, "outside.md")
	writeFileSync(outside, "private")
	for (const name of ["../outside.md", "a/b.md", "a\\b.md", ".hidden.md", "garden.txt"])
		expect(() => readTopic(name, dir)).toThrow()
	mkdirSync(dir)
	symlinkSync(outside, join(dir, "link.md"))
	expect(listTopics(dir)).toEqual([])
	expect(() => readTopic("link.md", dir)).toThrow()
	expect(() => writeTopic("link.md", "change", false, dir)).toThrow()
	expect(() => deleteTopic("link.md", dir)).toThrow()
	const linked = join(root, "linked")
	symlinkSync(dir, linked)
	expect(() => listTopics(linked)).toThrow()
	expect(() => writeTopic("garden.md", "change", true, linked)).toThrow()
	expect(readFileSync(outside, "utf8")).toBe("private")
})

it("preserves domain diagnostics for directories used as topic files", () => {
	const dir = fixture()
	mkdirSync(join(dir, "folder.md"))
	expect(() => readTopic("folder.md", dir)).toThrow("A subconscious topic must be a regular file")
	expect(() => writeTopic("folder.md", "", true, dir)).toThrow("Runtime records must be regular files")
	expect(() => writeTopic("folder.md", "", false, dir)).toThrow("A subconscious topic must be a regular file")
})
