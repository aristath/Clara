import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it } from "vitest"
import { filesystemTools, readFileChunk } from "./filesystem"

describe("read_file", () => {
	it("preserves complete raw JSON for deterministic task callers while model reads remain paged", async () => {
		const dir = mkdtempSync(join(tmpdir(), "clara-task-read-file-"))
		const path = join(dir, "result.json")
		try {
			const content = JSON.stringify({ values: Array.from({ length: 10_000 }, (_, index) => index) })
			writeFileSync(path, content)
			const tool = filesystemTools.find((entry) => entry.name === "read_file")!
			expect(await tool.execute({ path }, { playbookId: "research" })).toBe(content)
			const model = await tool.execute({ path }, { playbookId: "research", modelFacing: true })
			if (typeof model === "string") throw new Error("Model reads must retain paging metadata")
			expect(typeof model.data?.nextOffset).toBe("number")
		} finally {
			rmSync(dir, { recursive: true, force: true })
		}
	})
	it("reads unicode text by character offset and returns a continuation offset", async () => {
		const dir = mkdtempSync(join(tmpdir(), "clara-read-file-"))
		const path = join(dir, "result.txt")
		try {
			writeFileSync(path, "a😀bcd", "utf8")
			const result = await readFileChunk(path, 1, 3)
			expect(result).toEqual({
				ok: true,
				text: "😀bc",
				data: { path, offset: 1, endOffset: 4, totalCharacters: 5, nextOffset: 4 },
			})
		} finally {
			rmSync(dir, { recursive: true, force: true })
		}
	})

	it("caps direct tool reads and reports EOF without repeating content", async () => {
		const dir = mkdtempSync(join(tmpdir(), "clara-read-file-cap-"))
		const path = join(dir, "result.txt")
		try {
			writeFileSync(path, "x".repeat(30_000), "utf8")
			const tool = filesystemTools.find((entry) => entry.name === "read_file")!
			const first = (await tool.execute({ path })) as { text: string; data: Record<string, unknown> }
			expect(first.text.length).toBeLessThanOrEqual(12_000)
			expect(first.data.nextOffset).toBe(first.text.length)
			const eof = (await tool.execute({ path, offset: 30_000 })) as {
				text: string
				data: Record<string, unknown>
			}
			expect(eof).toMatchObject({ text: "", data: { offset: 30_000, nextOffset: null } })
		} finally {
			rmSync(dir, { recursive: true, force: true })
		}
	})

	it("rejects negative or non-integer paging arguments", async () => {
		const tool = filesystemTools.find((entry) => entry.name === "read_file")!
		await expect(tool.execute({ path: "/tmp/file", offset: -1 })).rejects.toThrow("offset")
		await expect(tool.execute({ path: "/tmp/file", max_chars: 1.5 })).rejects.toThrow("max_chars")
	})

	it("requires a session and a valid durable id for tool-result reads", async () => {
		const tool = filesystemTools.find((entry) => entry.name === "read_tool_result")!
		await expect(tool.execute({ result_id: "missing" }, {})).rejects.toThrow("active chat session")
		await expect(tool.execute({ result_id: "missing" }, { sessionId: "s1" })).rejects.toThrow("not available")
	})
})
