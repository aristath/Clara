import { expect, it } from "vitest"
import { nextChatMessage, readerSource } from "./message-reader"
import { FileChatStore } from "./file-store"
import { testChatFiles, fixtureSession, fixtureMessage } from "./file-test-support"

it("reads original user messages across restart without chasing appended audit activity", () => {
	const files = testChatFiles()
	fixtureSession(files, "chat")
	const first = fixtureMessage(files, "chat", "user", "My favourite shirt is blue; it feels like home.")
	fixtureMessage(files, "chat", "assistant", "I should remember that.")
	const second = fixtureMessage(files, "chat", "user", "Check my memories one message at a time.")
	const ctx = { sessionId: "chat", invocationId: "first" }
	const result = nextChatMessage({}, ctx, files)
	expect(result.data).toMatchObject({ message_id: first })
	expect(result.text).toContain("it feels like home")
	expect(nextChatMessage({}, ctx, files)).toEqual(result)
	fixtureMessage(files, "chat", "assistant", "Checking the first message.")
	fixtureMessage(files, "chat", "user", "Proceed")
	expect(readerSource("chat", files)).toEqual({ session_id: "chat", message_id: first })
	const restarted = new FileChatStore(files.directory, files.userId)
	expect(nextChatMessage({}, { ...ctx, invocationId: "second" }, restarted).data).toMatchObject({
		message_id: second,
	})
	expect(nextChatMessage({}, { ...ctx, invocationId: "end" }, restarted).data).toEqual({ done: true })
	expect(readerSource("chat", files)).toBeUndefined()
	expect(files.messages("chat")).toHaveLength(5)
})

it("pages a large message before advancing, and detects changed sources", () => {
	const files = testChatFiles()
	fixtureSession(files, "chat")
	const text = "A feeling with its exact words. 😀 ".repeat(200)
	const id = fixtureMessage(files, "chat", "user", text)
	const ctx = { sessionId: "chat", maxResultBytes: 2600 }
	let assembled = ""
	for (let page = 0; page < 30; page++) {
		const result = nextChatMessage({}, { ...ctx, invocationId: `page-${page}` }, files)
		expect(result.data?.message_id).toBe(id)
		assembled += result.text.slice(result.text.indexOf("\n") + 1)
		if (!result.data?.continued) break
	}
	expect(assembled).toBe(text)
	files.updateMessage("chat", id, (row) => {
		row.content.parts = [{ type: "text", text: "Changed" }]
	})
	expect(() => readerSource("chat", files)).toThrow("selected original changed")
	expect(nextChatMessage({ restart: true }, { ...ctx, invocationId: "restart" }, files).text).toContain("Changed")
	nextChatMessage({ restart: true }, { ...ctx, invocationId: "restart-again" }, files)
	const next = fixtureMessage(files, "chat", "user", "New request")
	expect(readerSource("chat", files)).toBeUndefined()
	expect(nextChatMessage({}, { ...ctx, invocationId: "end" }, files).data?.done).toBe(true)
	expect(nextChatMessage({ restart: true }, { ...ctx, invocationId: "new" }, files).data?.message_id).toBe(id)
	files.updateMessage("chat", next, (row) => {
		row.content.parts = [{ type: "text", text: "Changed next" }]
	})
	expect(() => nextChatMessage({}, { ...ctx, invocationId: "changed" }, files)).toThrow("changed or was removed")
})

it("remembers a selected conversation without requiring its ID on every call", () => {
	const files = testChatFiles()
	fixtureSession(files, "owner")
	fixtureSession(files, "other")
	fixtureMessage(files, "owner", "user", "Review the other conversation.")
	const id = fixtureMessage(files, "other", "user", "I miss my old dog.")
	fixtureMessage(files, "other", "user", "He was my partner.")
	expect(nextChatMessage({ session_id: "other" }, { sessionId: "owner" }, files).data?.message_id).toBe(id)
	expect(readerSource("owner", files)).toEqual({ session_id: "other", message_id: id })
	expect(nextChatMessage({}, { sessionId: "owner" }, files).text).toContain("He was my partner")
})

it("does not rebuild a restarted snapshot when the same invocation is replayed", () => {
	const files = testChatFiles()
	fixtureSession(files, "chat")
	fixtureMessage(files, "chat", "user", "Original selected message.")
	const ctx = { sessionId: "chat", invocationId: "restart-call" }
	const initial = nextChatMessage({ restart: true }, ctx, files)
	fixtureMessage(files, "chat", "user", "New material after the reader started.")
	expect(nextChatMessage({ restart: true }, ctx, files)).toEqual(initial)
	expect(nextChatMessage({}, { ...ctx, invocationId: "end" }, files).data?.done).toBe(true)
	expect(nextChatMessage({}, { ...ctx, invocationId: "end" }, files).data?.done).toBe(true)
})

it("respects a conversation lock when reading or reusing a capture source", async () => {
	const { markSessionPrivate } = await import("./privacy")
	const files = testChatFiles()
	fixtureSession(files, "owner")
	fixtureSession(files, "source")
	fixtureMessage(files, "source", "user", "A private personal account.")
	nextChatMessage({ session_id: "source" }, { sessionId: "owner", invocationId: "read" }, files)
	markSessionPrivate("source", "test-only-password", files)
	expect(() => nextChatMessage({}, { sessionId: "owner" }, files)).toThrow("locked")
	expect(() => readerSource("owner", files)).toThrow("locked")
})
