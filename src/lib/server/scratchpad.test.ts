import { mkdtemp, readFile, rm } from "node:fs/promises"
import { homedir, tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import {
	listScratchpad,
	readScratchpadFile,
	readScratchpadJson,
	resolveScratchpadPath,
	writeScratchpadFile,
	writeScratchpadJson,
	scratchpadRoot,
} from "./scratchpad"

let roots: string[] = []

async function tempRoot() {
	const root = await mkdtemp(join(tmpdir(), "assistant-scratchpad-test-"))
	roots.push(root)
	return root
}

afterEach(async () => {
	await Promise.all(roots.map((root) => rm(root, { recursive: true, force: true })))
	roots = []
})

describe("scratchpad files", () => {
	it("uses the shared scratchpad root with the user id as the final segment", () => {
		expect(scratchpadRoot("Dafni User")).toBe(join(homedir(), ".clara", "scratchpad", "dafni-user"))
	})

	it("keeps paths inside the scratchpad root", async () => {
		const root = await tempRoot()
		expect(resolveScratchpadPath("tasks/demo/latest.json", root)).toBe(join(root, "tasks/demo/latest.json"))
		expect(() => resolveScratchpadPath("../escape", root)).toThrow(/may not contain/)
		expect(() => resolveScratchpadPath("/tmp/escape", root)).toThrow(/must be relative/)
	})

	it("writes files atomically and supports append reads", async () => {
		const root = await tempRoot()
		await writeScratchpadFile("tasks/demo/artifacts.md", "one\n", { root })
		await writeScratchpadFile("tasks/demo/artifacts.md", "two\n", { root, mode: "append" })

		const result = await readScratchpadFile("tasks/demo/artifacts.md", { root })
		expect(result.content).toBe("one\ntwo\n")

		const entries = await listScratchpad("tasks", { root, recursive: true })
		expect(entries.map((entry) => entry.path)).toContain("tasks/demo/artifacts.md")
	})

	it("limits file reads without returning the whole file", async () => {
		const root = await tempRoot()
		await writeScratchpadFile("big.txt", "abcdef", { root })

		const result = await readScratchpadFile("big.txt", { root, maxBytes: 3 })

		expect(result.content).toBe("abc")
		expect(result.bytes).toBe(6)
		expect(result.truncated).toBe(true)
	})

	it("reads and writes JSON snapshots", async () => {
		const root = await tempRoot()
		await writeScratchpadJson("tasks/demo/latest.json", { active: 2 }, { root })

		await expect(readScratchpadJson("tasks/demo/latest.json", { root })).resolves.toEqual({ active: 2 })
		await expect(readScratchpadJson("missing.json", { root })).resolves.toBeNull()
	})

	it("lists missing scratchpad directories as empty", async () => {
		const root = await tempRoot()
		await expect(listScratchpad("missing", { root })).resolves.toEqual([])
	})
})
