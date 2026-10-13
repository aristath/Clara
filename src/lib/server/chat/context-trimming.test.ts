import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createSessionsDb } from "../core/user-db"
import { serializeContent, textContent } from "$lib/types/chat"
import { activateTrimmedContext, loadActiveContextSnapshot, StaleContextSnapshotError } from "./context-store"
import { trimStoredContext } from "./context-trimming"
vi.mock("./messages", () => ({
	toWireMessages: (row: { role: "user" | "assistant"; content: { parts: { text: string }[] } }) =>
		Promise.resolve([{ role: row.role, content: row.content.parts[0].text }]),
}))
let folder: string
let handle: ReturnType<typeof createSessionsDb>
beforeEach(() => {
	folder = mkdtempSync(join(tmpdir(), "clara-trim-"))
	handle = createSessionsDb(join(folder, "sessions.sqlite"))
	handle.stmts.insertSession.run("chat", "Chat", 1, 1, null)
})
afterEach(() => {
	handle.db.close()
	rmSync(folder, { recursive: true, force: true })
})
function insert(role: string, text: string) {
	return Number(handle.stmts.insertMessage.run("chat", role, serializeContent(textContent(text)), 1).lastInsertRowid)
}
it("persists eviction across database reopen without deleting raw history or pretending it is a summary", async () => {
	const old = insert("assistant", "Old output " + "x".repeat(12000))
	const request = insert("user", "Continue cataloging")
	const recent = insert("assistant", "Catalog has four entries; inspect item five next")
	const before = handle.db.prepare("SELECT id,content FROM messages ORDER BY id").all()
	const result = await trimStoredContext({
		sessionId: "chat",
		snapshot: loadActiveContextSnapshot("chat", handle.db),
		database: handle.db,
		model: "fixture",
		systemMessages: [{ role: "system", content: "Instructions" }],
		pendingMessages: [],
		protectedMessages: [{ role: "user", content: "Continue cataloging" }],
		tools: [],
		tokenLimit: 5000,
		resultBudget: 4000,
	})
	expect(result.omittedMessages).toBe(1)
	expect(result.messages).toContainEqual({
		role: "assistant",
		content: "Catalog has four entries; inspect item five next",
	})
	expect(handle.db.prepare("SELECT id,content FROM messages ORDER BY id").all()).toEqual(before)
	expect(handle.db.prepare("SELECT count(*) AS n FROM message_summaries").get()).toEqual({ n: 0 })
	handle.db.close()
	handle = createSessionsDb(join(folder, "sessions.sqlite"))
	expect(loadActiveContextSnapshot("chat", handle.db).messages.map((row) => row.id)).toEqual([request, recent])
	const tail = insert("assistant", "Item five is now cataloged")
	expect(loadActiveContextSnapshot("chat", handle.db).messages.map((row) => row.id)).toEqual([request, recent, tail])
	expect(handle.db.prepare("SELECT id FROM messages WHERE id=?").get(old)).toBeTruthy()
})
it("retains exact request and steering text while removing older completed exchanges", async () => {
	const first = insert("user", "Describe every image")
	insert("assistant", "x".repeat(12000))
	const steer = insert("user", "Keep the latest correction verbatim")
	const latest = insert("assistant", "Image five has been inspected")
	await trimStoredContext({
		sessionId: "chat",
		snapshot: loadActiveContextSnapshot("chat", handle.db),
		database: handle.db,
		model: "fixture",
		systemMessages: [],
		pendingMessages: [],
		protectedMessages: [
			{ role: "user", content: "Describe every image" },
			{ role: "user", content: "Keep the latest correction verbatim" },
		],
		tools: [],
		tokenLimit: 5000,
		resultBudget: 4000,
	})
	expect(loadActiveContextSnapshot("chat", handle.db).messages.map((row) => row.id)).toEqual([first, steer, latest])
})
it("refuses a stale trim without overwriting a newer snapshot", () => {
	const id = insert("user", "Task")
	const input = { sessionId: "chat", expectedSnapshotId: null, retainedMessageIds: [id], coveredMessageIds: [id] }
	const winner = activateTrimmedContext(input, handle.db)
	expect(() => activateTrimmedContext(input, handle.db)).toThrow(StaleContextSnapshotError)
	expect(loadActiveContextSnapshot("chat", handle.db).snapshotId).toBe(winner.snapshotId)
})
