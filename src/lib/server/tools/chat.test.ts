import { describe, expect, it } from "vitest"
import { serializeContent, textContent } from "$lib/types/chat"
import { createSessionsDb } from "../core/user-db"
import { chatTools, readChatMessages } from "./chat"
import { activateContextSummary } from "../chat/context-store"

describe("read_chat_messages", () => {
	it("reads exact raw messages and surrounding context from the active session", () => {
		const handle = createSessionsDb(":memory:")
		handle.stmts.insertSession.run("s1", "One", 1, 1, null)
		const ids = ["first", "second", "third"].map((text, index) =>
			Number(
				handle.stmts.insertMessage.run(
					"s1",
					index === 1 ? "assistant" : "user",
					serializeContent(textContent(text)),
					index + 1,
				).lastInsertRowid,
			),
		)

		const result = readChatMessages({ message_ids: [ids[1]], before: 1, after: 1 }, { sessionId: "s1" }, handle.db)

		expect(result.text).toContain(`Message #${ids[0]} (user): first`)
		expect(result.text).toContain(`Message #${ids[1]} (assistant): second`)
		expect(result.text).toContain(`Message #${ids[2]} (user): third`)
		expect(result.data).toEqual({ messageIds: ids, count: 3, sessionId: "s1" })
	})

	it("accepts an inclusive id range and rejects messages from another session", () => {
		const handle = createSessionsDb(":memory:")
		handle.stmts.insertSession.run("s1", "One", 1, 1, null)
		handle.stmts.insertSession.run("s2", "Two", 1, 1, null)
		const first = Number(handle.stmts.insertMessage.run("s1", "user", "one", 1).lastInsertRowid)
		const second = Number(handle.stmts.insertMessage.run("s1", "assistant", "two", 2).lastInsertRowid)
		const foreign = Number(handle.stmts.insertMessage.run("s2", "user", "secret", 3).lastInsertRowid)

		expect(readChatMessages({ from_id: first, to_id: second }, { sessionId: "s1" }, handle.db).data).toEqual({
			messageIds: [first, second],
			count: 2,
			sessionId: "s1",
		})
		expect(() => readChatMessages({ message_ids: [foreign] }, { sessionId: "s1" }, handle.db)).toThrow(
			"do not belong to session 's1'",
		)
	})

	it("expands a context summary handle to its exact raw source messages", () => {
		const handle = createSessionsDb(":memory:")
		handle.stmts.insertSession.run("s1", "One", 1, 1, null)
		const ids = ["first", "second", "latest"].map((text, index) =>
			Number(
				handle.stmts.insertMessage.run("s1", index % 2 ? "assistant" : "user", text, index + 1).lastInsertRowid,
			),
		)
		const summary = activateContextSummary(
			{
				sessionId: "s1",
				expectedSnapshotId: null,
				content: "summary",
				sourceMessageIds: ids.slice(0, 2),
				retainedMessageIds: [ids[2]],
				mode: "semantic",
			},
			handle.db,
		)

		const result = readChatMessages({ summary_id: summary.summaryMessageId }, { sessionId: "s1" }, handle.db)
		expect(result.data).toEqual({
			messageIds: ids.slice(0, 2),
			count: 2,
			summaryId: summary.summaryMessageId,
			sessionId: "s1",
		})
		expect(result.text).toContain("first")
		expect(result.text).toContain("second")
	})

	it("can retrieve an explicitly identified session returned by search", () => {
		const handle = createSessionsDb(":memory:")
		handle.stmts.insertSession.run("s1", "Current", 1, 1, null)
		handle.stmts.insertSession.run("s2", "Previous", 1, 1, null)
		const id = Number(handle.stmts.insertMessage.run("s2", "user", "recover me", 1).lastInsertRowid)
		const result = readChatMessages({ session_id: "s2", message_ids: [id] }, { sessionId: "s1" }, handle.db)
		expect(result.data).toEqual({ messageIds: [id], count: 1, sessionId: "s2" })
	})

	it("reads only current-session messages when another session is interleaved in a range", () => {
		const handle = createSessionsDb(":memory:")
		handle.stmts.insertSession.run("s1", "One", 1, 1, null)
		handle.stmts.insertSession.run("s2", "Two", 1, 1, null)
		const first = Number(handle.stmts.insertMessage.run("s1", "user", "one", 1).lastInsertRowid)
		handle.stmts.insertMessage.run("s2", "user", "not part of this chat", 2)
		const last = Number(handle.stmts.insertMessage.run("s1", "assistant", "three", 3).lastInsertRowid)

		const result = readChatMessages({ from_id: first, to_id: last }, { sessionId: "s1" }, handle.db)

		expect(result.data).toEqual({ messageIds: [first, last], count: 2, sessionId: "s1" })
		expect(result.text).not.toContain("not part of this chat")
	})

	it("validates missing ranges and bounded surrounding counts", () => {
		const handle = createSessionsDb(":memory:")
		handle.stmts.insertSession.run("s1", "One", 1, 1, null)
		const id = Number(handle.stmts.insertMessage.run("s1", "user", "one", 1).lastInsertRowid)

		expect(() => readChatMessages({}, { sessionId: "s1" }, handle.db)).toThrow("Provide message_ids")
		expect(() => readChatMessages({ message_ids: [id], before: 21 }, { sessionId: "s1" }, handle.db)).toThrow(
			"before must be an integer",
		)
	})

	it("never exposes an unfinished streaming assistant row", () => {
		const handle = createSessionsDb(":memory:")
		handle.stmts.insertSession.run("s1", "One", 1, 1, null)
		const raw = Number(handle.stmts.insertMessage.run("s1", "user", "done", 1).lastInsertRowid)
		const streaming = Number(
			handle.stmts.insertStreamingMessage.run("s1", "assistant", "partial private state", 2).lastInsertRowid,
		)

		expect(readChatMessages({ message_ids: [raw], after: 1 }, { sessionId: "s1" }, handle.db).text).not.toContain(
			"partial private state",
		)
		expect(() => readChatMessages({ message_ids: [streaming] }, { sessionId: "s1" }, handle.db)).toThrow(
			"do not belong to session 's1'",
		)
	})

	it("executes through the registered built-in tool", () => {
		const tool = chatTools.find((entry) => entry.name === "read_chat_messages")!

		expect(() => tool.execute({}, {})).toThrow("active chat session")
	})
})
