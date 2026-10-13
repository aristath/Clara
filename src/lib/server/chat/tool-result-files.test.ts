import { chatStore } from ".//file-store"
import { fixtureSession, fixtureMessage } from ".//file-test-support"
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it } from "vitest"
import { createUserStateDb } from "../core/user-db"
import { ToolJobStore } from "../tools/jobs/store"
import {
	cleanupExpiredToolResults,
	materializeToolResult,
	pageToolResult,
	readStoredToolResult,
	storedToolResultResponse,
	toolResultAbsolutePath,
} from "./tool-result-files"

function fixture() {
	const root = mkdtempSync(join(tmpdir(), "clara-tool-results-"))
	const handle = createUserStateDb(":memory:")
	for (const chat of chatStore().list()) chatStore().delete(chat.metadata.id)
	fixtureSession(chatStore(), "s1", "Chat", 1, 1, null)
	const messageId = Number(fixtureMessage(chatStore(), "s1", "assistant", "", 1))
	return { root, handle, messageId }
}

describe("tool result files", () => {
	it("pins active conversations and reuses identical saved output beyond the cleanup threshold", async () => {
		const { root, handle, messageId } = fixture()
		try {
			const input = { sessionId: "s1", messageId, toolCallId: "same-call", result: "saved" }
			const options = {
				managedRoot: root,
				now: () => Date.UTC(2026, 0, 1),
				maxInlineTokens: 1,
				estimateTokens: () => 20,
			}
			const first = await materializeToolResult(input, handle.db, options)
			expect(await cleanupExpiredToolResults(root, handle.db, Date.UTC(2026, 9, 1))).toBe(0)
			const second = await materializeToolResult(input, handle.db, options)
			expect(second.file?.id).toBe(first.file?.id)
			expect(handle.db.prepare("SELECT count(*) AS n FROM tool_result_files").get()).toEqual({ n: 1 })
			expect((await readStoredToolResult(first.file!.id, "s1", handle.db, root)).text).toBe("saved")
			chatStore().update("s1", (chat) => {
				chat.metadata.archived_at = 1
			})
			const jobs = new ToolJobStore(handle.db)
			const job = jobs.create({
				name: "unfinished",
				args: {},
				callId: "ongoing",
				mode: "wait",
				owner: { userId: "user-1", sessionId: "s1", runId: "ongoing", workspace: root },
				resources: [],
				dependencies: [],
			})
			expect(await cleanupExpiredToolResults(root, handle.db, Date.UTC(2026, 9, 1))).toBe(0)
			jobs.finish(job.id, "succeeded", { ok: true, text: "Finished" })
			expect(await cleanupExpiredToolResults(root, handle.db, Date.UTC(2026, 9, 1))).toBe(1)
		} finally {
			handle.db.close()
			rmSync(root, { recursive: true, force: true })
		}
	})
	it("pages large text under the tool-result token ceiling", () => {
		const page = pageToolResult("x".repeat(30_000), 0, 16_000)
		expect(page.text.length).toBe(10_976)
		expect(page.data.nextOffset).toBe(10_976)
	})

	it("uses the supplied byte budget without wasting half the page or losing Unicode at boundaries", () => {
		const content = "😀α漢".repeat(2_000)
		let offset = 0
		let recovered = ""
		do {
			const page = pageToolResult(content, offset, 16_000, 6_788)
			expect(Buffer.byteLength(page.text)).toBeLessThanOrEqual(6_788)
			if (page.data.nextOffset !== null) expect(Buffer.byteLength(page.text)).toBeGreaterThan(6_784)
			expect(page.data.endOffset).toBe(offset + [...page.text].length)
			recovered += page.text
			if (page.data.nextOffset === null) break
			offset = page.data.nextOffset
		} while (offset < [...content].length)
		expect(recovered).toBe(content)
	})

	it("labels a pure tool-result page with its durable id", () => {
		expect(storedToolResultResponse("result-1", "hello", 1, 2)).toEqual({
			ok: true,
			text: "el",
			data: { resultId: "result-1", offset: 1, endOffset: 3, totalCharacters: 5, nextOffset: 3 },
		})
	})
	it("keeps normal results inline without creating metadata or files", async () => {
		const { root, handle, messageId } = fixture()
		try {
			const result = await materializeToolResult(
				{ sessionId: "s1", messageId, toolCallId: "call-1", result: "small" },
				handle.db,
				{ estimateTokens: () => 2, maxInlineTokens: 10, now: () => Date.UTC(2026, 8, 9), managedRoot: root },
			)
			expect(result).toEqual({ contextResult: "small", file: null })
			expect(handle.db.prepare(`SELECT COUNT(*) AS count FROM tool_result_files`).get()).toEqual({ count: 0 })
			expect(existsSync(join(root, "tool-results"))).toBe(false)
		} finally {
			rmSync(root, { recursive: true, force: true })
		}
	})

	it("stores oversized results exactly and returns an expiring actionable reference", async () => {
		const { root, handle, messageId } = fixture()
		try {
			const raw = JSON.stringify({ rows: ["alpha", "beta"] })
			const createdAt = Date.UTC(2026, 8, 9, 12)
			const result = await materializeToolResult(
				{ sessionId: "s1", messageId, toolCallId: "call-2", result: raw },
				handle.db,
				{
					estimateTokens: () => 11,
					maxInlineTokens: 10,
					now: () => createdAt,
					id: () => "result-id",
					managedRoot: root,
				},
			)

			expect(result.file).toMatchObject({
				path: "@/tool-results/2026-09-09/result-id.json",
				expiresAt: Date.UTC(2026, 9, 9, 12),
			})
			expect(result.contextResult).toContain("@/tool-results/2026-09-09/result-id.json")
			expect(result.contextResult).toContain("Retention review: 2026-10-09")
			expect(result.contextResult).toContain("offset")
			expect(readFileSync(join(root, "tool-results", "2026-09-09", "result-id.json"), "utf8")).toBe(raw)
			await expect(readStoredToolResult("result-id", "s1", handle.db, root)).resolves.toMatchObject({ text: raw })
			const row = handle.db.prepare(`SELECT * FROM tool_result_files WHERE id = 'result-id'`).get() as Record<
				string,
				unknown
			>
			expect(row).toMatchObject({
				session_id: "s1",
				message_id: messageId,
				tool_call_id: "call-2",
				deleted_at: null,
			})
		} finally {
			rmSync(root, { recursive: true, force: true })
		}
	})

	it("deletes only registered expired files beneath the managed directory", async () => {
		const { root, handle, messageId } = fixture()
		try {
			const createdAt = Date.UTC(2026, 8, 9)
			const expired = await materializeToolResult(
				{ sessionId: "s1", messageId, toolCallId: "old", result: "old" },
				handle.db,
				{
					estimateTokens: () => 20,
					maxInlineTokens: 10,
					now: () => createdAt,
					id: () => "old",
					managedRoot: root,
				},
			)
			const fresh = await materializeToolResult(
				{ sessionId: "s1", messageId, toolCallId: "new", result: "new" },
				handle.db,
				{
					estimateTokens: () => 20,
					maxInlineTokens: 10,
					now: () => Date.UTC(2026, 9, 1),
					id: () => "new",
					managedRoot: root,
				},
			)
			const unrelated = join(root, "tool-results", "keep.txt")
			writeFileSync(unrelated, "keep")

			chatStore().update("s1", (chat) => {
				chat.metadata.archived_at = 1
			})
			const deleted = await cleanupExpiredToolResults(root, handle.db, Date.UTC(2026, 9, 10))

			expect(deleted).toBe(1)
			expect(existsSync(join(root, expired.file!.path.slice(2)))).toBe(false)
			expect(existsSync(join(root, fresh.file!.path.slice(2)))).toBe(true)
			expect(readFileSync(unrelated, "utf8")).toBe("keep")
			expect(handle.db.prepare(`SELECT deleted_at FROM tool_result_files WHERE id = 'old'`).get()).toEqual({
				deleted_at: Date.UTC(2026, 9, 10),
			})
		} finally {
			rmSync(root, { recursive: true, force: true })
		}
	})

	it("falls back to exact database storage when the managed directory cannot be created", async () => {
		const { root, handle, messageId } = fixture()
		try {
			writeFileSync(join(root, "tool-results"), "blocking file")
			const result = await materializeToolResult(
				{ sessionId: "s1", messageId, toolCallId: "call", result: "large" },
				handle.db,
				{
					estimateTokens: () => 20,
					maxInlineTokens: 10,
					id: () => "db-result",
					managedRoot: root,
				},
			)
			expect(result.contextResult).toContain('read_tool_result(result_id="db-result"')
			expect(
				handle.db.prepare(`SELECT path, content FROM tool_result_files WHERE id = 'db-result'`).get(),
			).toEqual({
				path: "db://tool-results/db-result",
				content: "large",
			})
			await expect(readStoredToolResult("db-result", "s1", handle.db, root, 0, 20)).resolves.toMatchObject({
				text: "large",
				data: { nextOffset: null },
			})
		} finally {
			rmSync(root, { recursive: true, force: true })
		}
	})

	it("pages database-backed results by token-safe character offsets", async () => {
		const { root, handle, messageId } = fixture()
		try {
			writeFileSync(join(root, "tool-results"), "blocking file")
			await materializeToolResult(
				{ sessionId: "s1", messageId, toolCallId: "call", result: "x".repeat(30_000) },
				handle.db,
				{
					estimateTokens: () => 20_000,
					maxInlineTokens: 10,
					id: () => "paged-db-result",
					managedRoot: root,
				},
			)
			const page = await readStoredToolResult("paged-db-result", "s1", handle.db, root, 0, 16_000)
			expect(page.text.length).toBeLessThanOrEqual(12_000)
			expect(page.data.nextOffset).toBe(page.text.length)
			await expect(readStoredToolResult("paged-db-result", "other", handle.db, root)).rejects.toThrow(
				"not available",
			)
		} finally {
			rmSync(root, { recursive: true, force: true })
		}
	})

	it("maps public tool-result aliases to the managed Clara root", () => {
		expect(toolResultAbsolutePath("@/tool-results/2026-09-09/result.txt", "/srv/clara")).toBe(
			"/srv/clara/tool-results/2026-09-09/result.txt",
		)
		expect(() => toolResultAbsolutePath("@/other/result.txt", "/srv/clara")).toThrow("managed tool result")
	})

	it("runs expiry cleanup at most daily during ordinary tool-result handling", async () => {
		const { root, handle, messageId } = fixture()
		try {
			const firstDay = Date.UTC(2026, 8, 1)
			const saved = await materializeToolResult(
				{ sessionId: "s1", messageId, toolCallId: "old", result: "large" },
				handle.db,
				{
					estimateTokens: () => 20,
					maxInlineTokens: 10,
					now: () => firstDay,
					id: () => "old-daily",
					managedRoot: root,
				},
			)
			const absolute = join(root, saved.file!.path.slice(2))
			expect(existsSync(absolute)).toBe(true)
			chatStore().update("s1", (chat) => {
				chat.metadata.archived_at = 1
			})

			await materializeToolResult(
				{ sessionId: "s1", messageId, toolCallId: "small", result: "small" },
				handle.db,
				{
					estimateTokens: () => 1,
					maxInlineTokens: 10,
					now: () => Date.UTC(2026, 9, 2),
					managedRoot: root,
				},
			)

			expect(existsSync(absolute)).toBe(false)
		} finally {
			rmSync(root, { recursive: true, force: true })
		}
	})

	it("refuses an existing managed path and removes files after metadata insertion fails", async () => {
		const { root, handle, messageId } = fixture()
		const options = {
			estimateTokens: () => 20,
			maxInlineTokens: 10,
			id: () => "collision",
			managedRoot: root,
		}
		try {
			await materializeToolResult(
				{ sessionId: "s1", messageId, toolCallId: "first", result: "large" },
				handle.db,
				options,
			)
			await expect(
				materializeToolResult(
					{ sessionId: "s1", messageId, toolCallId: "second", result: "large" },
					handle.db,
					options,
				),
			).resolves.toEqual({ contextResult: "large", file: null })

			handle.db.exec(
				"CREATE TEMP TRIGGER reject_result_metadata BEFORE INSERT ON tool_result_files WHEN NEW.session_id = 'missing' BEGIN SELECT RAISE(ABORT, 'metadata write failure'); END",
			)
			await expect(
				materializeToolResult({ sessionId: "missing", toolCallId: "third", result: "large" }, handle.db, {
					...options,
					id: () => "foreign-key-failure",
				}),
			).resolves.toEqual({ contextResult: "large", file: null })
			expect(
				existsSync(
					join(root, "tool-results", new Date().toISOString().slice(0, 10), "foreign-key-failure.txt"),
				),
			).toBe(false)
		} finally {
			rmSync(root, { recursive: true, force: true })
		}
	})

	it("removes a result that fails post-write hash verification", async () => {
		const { root, handle, messageId } = fixture()
		try {
			const result = await materializeToolResult(
				{ sessionId: "s1", messageId, toolCallId: "verify", result: "large" },
				handle.db,
				{
					estimateTokens: () => 20,
					maxInlineTokens: 10,
					id: () => "bad-hash",
					managedRoot: root,
					verifyStoredResult: () => false,
				},
			)
			expect(result.file?.path).toBe("db://tool-results/bad-hash")
			expect(handle.db.prepare(`SELECT content FROM tool_result_files WHERE id = 'bad-hash'`).get()).toEqual({
				content: "large",
			})
			expect(existsSync(join(root, "tool-results", new Date().toISOString().slice(0, 10), "bad-hash.txt"))).toBe(
				false,
			)
		} finally {
			rmSync(root, { recursive: true, force: true })
		}
	})
})
