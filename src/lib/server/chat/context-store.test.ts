import { describe, expect, it } from "vitest"
import { textContent, serializeContent } from "$lib/types/chat"
import { createSessionsDb } from "../core/user-db"
import {
	activateContextSummary,
	loadActiveContext,
	loadActiveContextSnapshot,
	loadActiveContextSummaries,
	StaleContextSnapshotError,
} from "./context-store"

describe("context store", () => {
	it("activates a summary without changing its raw source messages and appends the raw tail", () => {
		const handle = createSessionsDb(":memory:")
		const now = 1_000
		handle.stmts.insertSession.run("s1", "Chat", now, now, null)
		const first = Number(
			handle.stmts.insertMessage.run("s1", "user", serializeContent(textContent("first")), now).lastInsertRowid,
		)
		const second = Number(
			handle.stmts.insertMessage.run("s1", "assistant", serializeContent(textContent("second")), now + 1)
				.lastInsertRowid,
		)
		const third = Number(
			handle.stmts.insertMessage.run("s1", "user", serializeContent(textContent("third")), now + 2)
				.lastInsertRowid,
		)
		const before = handle.db.prepare(`SELECT id, role, content FROM messages ORDER BY id`).all()

		const committed = activateContextSummary(
			{
				sessionId: "s1",
				expectedSnapshotId: null,
				content: textContent("First and second established the topic."),
				sourceMessageIds: [first, second],
				retainedMessageIds: [third],
				mode: "semantic",
				model: "test-model",
				hierarchyLevel: 0,
			},
			handle.db,
		)

		expect(
			handle.db.prepare(`SELECT id, role, content FROM messages WHERE kind = 'raw' ORDER BY id`).all(),
		).toEqual(before)
		expect(committed).toMatchObject({ sourceMessageIds: [first, second], highWaterMessageId: third })
		expect(loadActiveContext("s1", handle.db).map((message) => [message.kind, message.id])).toEqual([
			["summary", committed.summaryMessageId],
			["raw", third],
		])

		const tail = Number(
			handle.stmts.insertMessage.run("s1", "assistant", serializeContent(textContent("fourth")), now + 3)
				.lastInsertRowid,
		)
		expect(loadActiveContext("s1", handle.db).map((message) => message.id)).toEqual([
			committed.summaryMessageId,
			third,
			tail,
		])
	})

	it("rejects a stale activation instead of overwriting the newer snapshot", () => {
		const handle = createSessionsDb(":memory:")
		handle.stmts.insertSession.run("s1", "One", 1, 1, null)
		const ids = ["one", "two", "three"].map((text, index) =>
			Number(
				handle.stmts.insertMessage.run("s1", index % 2 ? "assistant" : "user", text, index + 1).lastInsertRowid,
			),
		)
		const captured = loadActiveContextSnapshot("s1", handle.db)
		const winner = activateContextSummary(
			{
				sessionId: "s1",
				expectedSnapshotId: captured.snapshotId,
				content: "winner",
				sourceMessageIds: ids.slice(0, 2),
				retainedMessageIds: [ids[2]],
				mode: "semantic",
			},
			handle.db,
		)

		expect(() =>
			activateContextSummary(
				{
					sessionId: "s1",
					expectedSnapshotId: captured.snapshotId,
					content: "stale loser",
					sourceMessageIds: ids.slice(0, 2),
					retainedMessageIds: [ids[2]],
					mode: "semantic",
				},
				handle.db,
			),
		).toThrow(StaleContextSnapshotError)
		expect(loadActiveContextSnapshot("s1", handle.db).snapshotId).toBe(winner.snapshotId)
		expect(handle.db.prepare(`SELECT COUNT(*) AS count FROM messages WHERE content = 'stale loser'`).get()).toEqual(
			{ count: 0 },
		)
	})

	it("rejects overlapping source and retained messages", () => {
		const handle = createSessionsDb(":memory:")
		handle.stmts.insertSession.run("s1", "One", 1, 1, null)
		const id = Number(handle.stmts.insertMessage.run("s1", "user", "one", 1).lastInsertRowid)
		expect(() =>
			activateContextSummary(
				{
					sessionId: "s1",
					expectedSnapshotId: null,
					content: "invalid",
					sourceMessageIds: [id],
					retainedMessageIds: [id],
					mode: "semantic",
				},
				handle.db,
			),
		).toThrow("both summarized and retained")
	})

	it("rejects cross-session and streaming sources without committing anything", () => {
		const handle = createSessionsDb(":memory:")
		handle.stmts.insertSession.run("s1", "One", 1, 1, null)
		handle.stmts.insertSession.run("s2", "Two", 1, 1, null)
		const foreign = Number(handle.stmts.insertMessage.run("s2", "user", "foreign", 1).lastInsertRowid)
		handle.db.prepare(`UPDATE messages SET state = 'streaming' WHERE id = ?`).run(foreign)

		expect(() =>
			activateContextSummary(
				{
					sessionId: "s1",
					expectedSnapshotId: null,
					content: textContent("invalid"),
					sourceMessageIds: [foreign],
					retainedMessageIds: [],
					mode: "semantic",
					hierarchyLevel: 0,
				},
				handle.db,
			),
		).toThrow("finalized messages from session 's1'")
		expect(handle.db.prepare(`SELECT COUNT(*) AS count FROM message_summaries`).get()).toEqual({ count: 0 })
		expect(handle.db.prepare(`SELECT COUNT(*) AS count FROM context_snapshots`).get()).toEqual({ count: 0 })
	})

	it("derives hierarchy depth and flattened raw provenance from nested summaries", () => {
		const handle = createSessionsDb(":memory:")
		handle.stmts.insertSession.run("s1", "One", 1, 1, null)
		const ids = ["one", "two", "three", "four"].map((content, index) =>
			Number(
				handle.stmts.insertMessage.run("s1", index % 2 ? "assistant" : "user", content, index + 1)
					.lastInsertRowid,
			),
		)
		const first = activateContextSummary(
			{
				sessionId: "s1",
				expectedSnapshotId: null,
				content: "first summary",
				sourceMessageIds: ids.slice(0, 2),
				retainedMessageIds: [ids[2]],
				mode: "semantic",
				hierarchyLevel: 0,
			},
			handle.db,
		)

		const second = activateContextSummary(
			{
				sessionId: "s1",
				expectedSnapshotId: first.snapshotId,
				content: "second summary",
				sourceMessageIds: [first.summaryMessageId, ids[2]],
				retainedMessageIds: [ids[3]],
				mode: "semantic",
			},
			handle.db,
		)

		expect(
			handle.db
				.prepare(`SELECT hierarchy_level FROM message_summaries WHERE summary_message_id = ?`)
				.get(second.summaryMessageId),
		).toEqual({ hierarchy_level: 1 })
		expect(
			handle.db
				.prepare(`SELECT raw_message_id FROM summary_raw_sources WHERE summary_message_id = ? ORDER BY ordinal`)
				.all(second.summaryMessageId),
		).toEqual(ids.slice(0, 3).map((raw_message_id) => ({ raw_message_id })))
		expect(loadActiveContextSummaries("s1", handle.db)).toEqual([
			expect.objectContaining({
				snapshotId: second.snapshotId,
				summaryMessageId: second.summaryMessageId,
				content: textContent("second summary"),
				coveredThroughMessageId: ids[2],
				sourceMessageCount: 3,
				hierarchyLevel: 1,
			}),
		])
	})

	it("returns no active summary for an uncompacted session", () => {
		const handle = createSessionsDb(":memory:")
		handle.stmts.insertSession.run("s1", "One", 1, 1, null)
		handle.stmts.insertMessage.run("s1", "user", "one", 1)

		expect(loadActiveContextSummaries("s1", handle.db)).toEqual([])
	})

	it("rejects an explicitly invalid hierarchy level", () => {
		const handle = createSessionsDb(":memory:")
		handle.stmts.insertSession.run("s1", "One", 1, 1, null)
		const source = Number(handle.stmts.insertMessage.run("s1", "user", "one", 1).lastInsertRowid)

		expect(() =>
			activateContextSummary(
				{
					sessionId: "s1",
					expectedSnapshotId: null,
					content: "invalid",
					sourceMessageIds: [source],
					retainedMessageIds: [],
					mode: "semantic",
					hierarchyLevel: -1,
				},
				handle.db,
			),
		).toThrow("non-negative integer")
		expect(() =>
			activateContextSummary(
				{
					sessionId: "s1",
					expectedSnapshotId: null,
					content: "invalid",
					sourceMessageIds: [0],
					retainedMessageIds: [],
					mode: "semantic",
				},
				handle.db,
			),
		).toThrow("positive integers")
	})
})

it("does not commit a summary that missed a late result appended to a finalized source", () => {
	const handle = createSessionsDb(":memory:")
	try {
		handle.stmts.insertSession.run("chat", "Chat", 1, 1, null)
		const id = Number(
			handle.stmts.insertMessage.run("chat", "assistant", serializeContent(textContent("Job accepted")), 1)
				.lastInsertRowid,
		)
		const captured = loadActiveContextSnapshot("chat", handle.db)
		handle.stmts.updateMessageContent.run(serializeContent(textContent("Job completed; image ready")), id)
		expect(() =>
			activateContextSummary(
				{
					sessionId: "chat",
					expectedSnapshotId: null,
					expectedMessages: captured.messages,
					content: "Job was accepted",
					sourceMessageIds: [id],
					retainedMessageIds: [],
					mode: "semantic",
				},
				handle.db,
			),
		).toThrow(StaleContextSnapshotError)
		expect(loadActiveContextSnapshot("chat", handle.db).snapshotId).toBeNull()
	} finally {
		handle.db.close()
	}
})
