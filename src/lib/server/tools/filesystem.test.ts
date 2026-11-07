import { existsSync, linkSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it, vi } from "vitest"
import { restartTestCoreOwner } from "../../../server/test-core-owner"
import { domainTransport } from "../core/domain-client"
import { GoTransportError } from "../core/go-engine"
import { filesystemTools, readFileChunk } from "./filesystem"

describe("read_file", () => {
	it("retains accepted append bytes and links after a lost reply and actual Core loss", async () => {
		const directory = mkdtempSync(join(tmpdir(), "clara-write-recovery-"))
		const path = join(directory, "target")
		const alias = join(directory, "alias")
		const write = filesystemTools.find((entry) => entry.name === "write_file")!
		const original = domainTransport.async
		writeFileSync(path, "start", { mode: 0o640 })
		linkSync(path, alias)
		const before = statSync(path)
		let lost = false
		const spy = vi.spyOn(domainTransport, "async").mockImplementation(async (request, signal) => {
			const reply = await original<Record<string, unknown>>(request, signal)
			if (!lost && request.domain === "tool" && request.op === "write_file" && !reply.next && !reply.error) {
				lost = true
				await restartTestCoreOwner()
				throw new GoTransportError("Accepted append completion reply lost")
			}
			return reply
		})
		try {
			expect(await write.execute({ path, content: "α🐶", append: true })).toBe(`OK - wrote 3 bytes to ${path}`)
			expect(lost).toBe(true)
			expect(readFileSync(alias, "utf8")).toBe("startα🐶")
			expect(statSync(path).ino).toBe(before.ino)
			expect(statSync(path).mode).toBe(before.mode)
		} finally {
			spy.mockRestore()
			rmSync(directory, { recursive: true, force: true })
		}
	})
	it("keeps Node's filename encoding while preserving the requested path metadata", async () => {
		const directory = mkdtempSync(join(tmpdir(), "clara-file-name-"))
		const path = join(directory, "\ud800.txt")
		const read = filesystemTools.find((entry) => entry.name === "read_file")!
		try {
			writeFileSync(path, "α🐶")
			expect(await read.execute({ path })).toMatchObject({ text: "α🐶", data: { path } })
		} finally {
			rmSync(directory, { recursive: true, force: true })
		}
	})
	it("protects saved identity revisions from unreviewed file writes", async () => {
		const { identityDirectory, saveIdentity, getIdentity } = await import("../core/identity-test-support")
		await saveIdentity("soul", "approved identity", 0)
		const write = filesystemTools.find((entry) => entry.name === "write_file")!
		await expect(
			write.execute({ path: join(identityDirectory("soul"), "000001", "SOUL-CORE.md"), content: "bypass" }),
		).rejects.toThrow("propose_identity_edit")
		expect(getIdentity("soul")).toBe("approved identity")
	})
	it("protects identity revisions and profile reads through directory and file symlink aliases", async () => {
		const { identityDirectory, saveIdentity, getIdentity } = await import("../core/identity-test-support")
		await saveIdentity("soul", "approved identity", 0)
		await saveIdentity("soul", "private identity", 0, "other-profile")
		const directory = mkdtempSync(join(tmpdir(), "clara-identity-alias-"))
		const own = join(identityDirectory("soul"), "000001", "SOUL-CORE.md")
		const foreign = join(identityDirectory("soul", "other-profile"), "000001", "SOUL-CORE.md")
		const ownBytes = readFileSync(own)
		const read = filesystemTools.find((entry) => entry.name === "read_file")!
		const write = filesystemTools.find((entry) => entry.name === "write_file")!
		try {
			symlinkSync(identityDirectory("soul"), join(directory, "own"))
			symlinkSync(own, join(directory, "own.md"))
			symlinkSync(identityDirectory("soul", "other-profile"), join(directory, "foreign"))
			symlinkSync(foreign, join(directory, "foreign.md"))
			for (const path of [
				join(directory, "own", "000001", "SOUL-CORE.md"),
				join(directory, "own.md"),
				join(directory, "own", "000002.md"),
			]) {
				await expect(write.execute({ path, content: "bypass" })).rejects.toThrow("propose_identity_edit")
			}
			for (const path of [join(directory, "foreign", "000001", "SOUL-CORE.md"), join(directory, "foreign.md")]) {
				await expect(read.execute({ path })).rejects.toThrow("another profile")
			}
			// A dangling final symlink must not let write_file create a managed revision either.
			const missing = join(identityDirectory("soul"), "000003.md")
			symlinkSync(missing, join(directory, "dangling.md"))
			await expect(write.execute({ path: join(directory, "dangling.md"), content: "bypass" })).rejects.toThrow()
			expect(existsSync(missing)).toBe(false)
			expect(readFileSync(own)).toEqual(ownBytes)
			expect(getIdentity("soul", "other-profile")).toBe("private identity")
			const ownRead = await read.execute({ path: join(directory, "own.md") })
			expect(typeof ownRead === "string" ? ownRead : ownRead.text).toContain("approved identity")
			// Ordinary file aliases remain usable.
			writeFileSync(join(directory, "ordinary.md"), "original")
			symlinkSync(join(directory, "ordinary.md"), join(directory, "ordinary-alias.md"))
			await write.execute({ path: join(directory, "ordinary-alias.md"), content: "allowed" })
			expect(readFileSync(join(directory, "ordinary.md"), "utf8")).toBe("allowed")
		} finally {
			rmSync(directory, { recursive: true, force: true })
		}
	})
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
