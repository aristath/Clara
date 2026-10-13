import { testChatFiles, fixtureSession, fixtureMessage } from "../chat/file-test-support"
import { describe, expect, it } from "vitest"
import { serializeContent, textContent } from "$lib/types/chat"
import { chatTools, readChatMessages } from "./chat"

describe("read_chat_messages", () => {
	it("reads exact raw messages and surrounding context from the active session", () => {
		const handle = testChatFiles()
		fixtureSession(handle, "s1", "One", 1, 1, null)
		const ids = ["first", "second", "third"].map((text, index) =>
			Number(
				fixtureMessage(
					handle,
					"s1",
					index === 1 ? "assistant" : "user",
					serializeContent(textContent(text)),
					index + 1,
				),
			),
		)

		const result = readChatMessages({ message_ids: [ids[1]], before: 1, after: 1 }, { sessionId: "s1" }, handle)

		expect(result.text).toContain(`Message #${ids[0]} (user): first`)
		expect(result.text).toContain(`Message #${ids[1]} (assistant): second`)
		expect(result.text).toContain(`Message #${ids[2]} (user): third`)
		expect(result.data).toEqual({ messageIds: ids, count: 3, sessionId: "s1" })
	})

	it("accepts an inclusive id range and rejects messages from another session", () => {
		const handle = testChatFiles()
		fixtureSession(handle, "s1", "One", 1, 1, null)
		fixtureSession(handle, "s2", "Two", 1, 1, null)
		const first = Number(fixtureMessage(handle, "s1", "user", "one", 1))
		const second = Number(fixtureMessage(handle, "s1", "assistant", "two", 2))
		const foreign = Number(fixtureMessage(handle, "s2", "user", "secret", 3))

		expect(readChatMessages({ from_id: first, to_id: second }, { sessionId: "s1" }, handle).data).toEqual({
			messageIds: [first, second],
			count: 2,
			sessionId: "s1",
		})
		expect(() => readChatMessages({ message_ids: [foreign] }, { sessionId: "s1" }, handle)).toThrow(
			"do not belong to session 's1'",
		)
	})

	it("can retrieve an explicitly identified session returned by search", () => {
		const handle = testChatFiles()
		fixtureSession(handle, "s1", "Current", 1, 1, null)
		fixtureSession(handle, "s2", "Previous", 1, 1, null)
		const id = Number(fixtureMessage(handle, "s2", "user", "recover me", 1))
		const result = readChatMessages({ session_id: "s2", message_ids: [id] }, { sessionId: "s1" }, handle)
		expect(result.data).toEqual({ messageIds: [id], count: 1, sessionId: "s2" })
	})

	it("reads only current-session messages when another session is interleaved in a range", () => {
		const handle = testChatFiles()
		fixtureSession(handle, "s1", "One", 1, 1, null)
		fixtureSession(handle, "s2", "Two", 1, 1, null)
		const first = Number(fixtureMessage(handle, "s1", "user", "one", 1))
		fixtureMessage(handle, "s2", "user", "not part of this chat", 2)
		const last = Number(fixtureMessage(handle, "s1", "assistant", "three", 3))

		const result = readChatMessages({ from_id: first, to_id: last }, { sessionId: "s1" }, handle)

		expect(result.data).toEqual({ messageIds: [first, last], count: 2, sessionId: "s1" })
		expect(result.text).not.toContain("not part of this chat")
	})

	it("validates missing ranges and bounded surrounding counts", () => {
		const handle = testChatFiles()
		fixtureSession(handle, "s1", "One", 1, 1, null)
		const id = Number(fixtureMessage(handle, "s1", "user", "one", 1))

		expect(() => readChatMessages({}, { sessionId: "s1" }, handle)).toThrow("Provide message_ids")
		expect(() => readChatMessages({ message_ids: [id], before: 21 }, { sessionId: "s1" }, handle)).toThrow(
			"before must be an integer",
		)
	})

	it("never exposes an unfinished streaming assistant row", () => {
		const handle = testChatFiles()
		fixtureSession(handle, "s1", "One", 1, 1, null)
		const raw = Number(fixtureMessage(handle, "s1", "user", "done", 1))
		const streaming = Number(fixtureMessage(handle, "s1", "assistant", "partial private state", 2, "streaming"))

		expect(readChatMessages({ message_ids: [raw], after: 1 }, { sessionId: "s1" }, handle).text).not.toContain(
			"partial private state",
		)
		expect(() => readChatMessages({ message_ids: [streaming] }, { sessionId: "s1" }, handle)).toThrow(
			"do not belong to session 's1'",
		)
	})

	it("executes through the registered built-in tool", () => {
		const tool = chatTools.find((entry) => entry.name === "read_chat_messages")!

		expect(() => tool.execute({}, {})).toThrow("active chat session")
	})
})
