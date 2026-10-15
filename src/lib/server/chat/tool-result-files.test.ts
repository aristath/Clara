import { testJobStore } from "../tools/jobs/test-support"
import { chatStore } from "./file-store"
import { fixtureSession } from "./file-test-support"
import { mkdtempSync, rmSync, writeFileSync, existsSync, symlinkSync, readFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import { createUserStateDb } from "../core/user-db"
import {
	cleanupExpiredToolResults,
	materializeToolResult,
	pageToolResult,
	readStoredToolResult,
	storedToolResultResponse,
	toolResultRecords,
} from "./tool-result-files"

const roots: string[] = []
afterEach(() => {
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})
function fixture() {
	const root = mkdtempSync(join(tmpdir(), "clara-tool-results-"))
	roots.push(root)
	for (const chat of chatStore().list()) chatStore().delete(chat.metadata.id)
	fixtureSession(chatStore(), "s1")
	const input = { sessionId: "s1", messageId: 1, toolCallId: "same-call", result: "saved" }
	const options = { managedRoot: root, now: () => Date.UTC(2026, 0, 1), maxInlineTokens: 1, estimateTokens: () => 20 }
	return { root, input, options }
}
describe("file-owned tool results", () => {
	it("stores exact output and reuses it without a database or duplicate files", async () => {
		const { root, input, options } = fixture()
		const first = materializeToolResult(input, options)
		const second = materializeToolResult(input, options)
		expect(second.file?.id).toBe(first.file?.id)
		expect(toolResultRecords(root)).toHaveLength(1)
		expect(first.contextResult).toContain(`read_tool_result(result_id="${first.file!.id}"`)
		expect((JSON.parse(readFileSync(first.file!.path, "utf8")) as { content: string }).content).toBe(input.result)
		expect((await readStoredToolResult(first.file!.id, "s1", undefined, root)).text).toBe(input.result)
		await expect(readStoredToolResult(first.file!.id, "another", undefined, root)).rejects.toThrow("not available")
	})
	it("keeps normal results inline without creating files", () => {
		const { root, input } = fixture()
		expect(materializeToolResult(input, { managedRoot: root })).toEqual({
			contextResult: "saved",
			file: null,
		})
		expect(existsSync(join(root, ".results"))).toBe(false)
	})
	it("pins active chats, queued work, and generic pending jobs during retention cleanup", () => {
		const { root, input, options } = fixture()
		materializeToolResult(input, options)
		const now = Date.UTC(2026, 9, 1)
		expect(cleanupExpiredToolResults(root, undefined, now)).toBe(0)
		chatStore().update("s1", (chat) => {
			chat.metadata.archived_at = 1
		})
		const { db } = createUserStateDb(":memory:")
		try {
			const store = testJobStore()
			const job = store.create({
				name: "unfinished",
				args: {},
				callId: "ongoing",
				mode: "wait",
				owner: { userId: "user-1", sessionId: "s1", runId: "ongoing", workspace: root },
				resources: [],
				dependencies: [],
			})
			expect(cleanupExpiredToolResults(root, store, now)).toBe(0)
			store.finish(job.id, "succeeded", { ok: true, text: "Done" })
			expect(cleanupExpiredToolResults(root, store, now)).toBe(1)
			expect(toolResultRecords(root)).toEqual([])
			expect(db.prepare("SELECT 1 FROM sqlite_master WHERE name='tool_result_files'").get()).toBeUndefined()
		} finally {
			db.close()
		}
	})
	it("does not remove unregistered files or fresh output", () => {
		const { root, input, options } = fixture()
		materializeToolResult(input, { ...options, now: Date.now })
		writeFileSync(join(root, ".results", "unregistered.txt"), "keep")
		chatStore().update("s1", (chat) => {
			chat.metadata.archived_at = 1
		})
		expect(cleanupExpiredToolResults(root)).toBe(0)
		expect(existsSync(join(root, ".results", "unregistered.txt"))).toBe(true)
	})
	it("bounds model output if file persistence fails and never creates a database fallback", () => {
		const { root, input, options } = fixture()
		writeFileSync(join(root, ".results"), "blocking file")
		const result = materializeToolResult({ ...input, result: "x".repeat(50000), maxContextBytes: 2000 }, options)
		expect(result.file).toBeNull()
		expect(Buffer.byteLength(result.contextResult)).toBeLessThanOrEqual(2000)
		expect(result.contextResult).not.toContain("db://")
	})
	it("rejects failed integrity checks and symlink storage", () => {
		const { root, input, options } = fixture()
		const result = materializeToolResult(input, { ...options, verifyStoredResult: () => false })
		expect(result.file).toBeNull()
		expect(toolResultRecords(root)).toEqual([])
		rmSync(join(root, ".results"), { recursive: true })
		const target = mkdtempSync(join(tmpdir(), "clara-result-target-"))
		roots.push(target)
		symlinkSync(target, join(root, ".results"))
		expect(materializeToolResult(input, options).file).toBeNull()
		expect(existsSync(join(target, "output.json"))).toBe(false)
	})
	it("references canonical execution results without storing a second copy", () => {
		const { root, input } = fixture()
		const result = materializeToolResult(
			{ ...input, resultId: "job:existing:result", resultUpdatedAt: 123 },
			{ managedRoot: root },
		)
		expect(result.file).toBeNull()
		expect(result.contextResult).toContain("Saved result: job:existing:result; version=123")
		expect(existsSync(join(root, ".results"))).toBe(false)
	})
	it("pages Unicode output without losing characters or exceeding bytes", () => {
		const content = "😀α漢".repeat(2000)
		let offset = 0,
			recovered = ""
		for (;;) {
			const page = pageToolResult(content, offset, 16000, 6788)
			expect(Buffer.byteLength(page.text)).toBeLessThanOrEqual(6788)
			recovered += page.text
			if (page.data.nextOffset === null) break
			expect(page.data.nextOffset).toBeGreaterThan(offset)
			offset = page.data.nextOffset
		}
		expect(recovered).toBe(content)
	})
	it("labels result pages with their durable ID", () => {
		expect(storedToolResultResponse("result-1", "hello", 1, 2)).toEqual({
			ok: true,
			text: "el",
			data: { resultId: "result-1", offset: 1, endOffset: 3, totalCharacters: 5, nextOffset: 3 },
		})
	})
})
