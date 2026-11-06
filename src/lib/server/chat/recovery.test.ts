import { expect, it } from "vitest"
import { readDocument, updateDocument } from "./document"
import { serializeMarkdownChat } from "./markdown"
import { fixtureMessage, fixtureSession, fixtureRunRecord, testChatFiles } from "./file-test-support"
import { recoverFileChats } from "./recovery"

it("recovers live partial output after restart and removes only empty placeholders", () => {
	const files = testChatFiles()
	fixtureSession(files, "partial")
	fixtureSession(files, "empty")
	const partial = fixtureMessage(files, "partial", "assistant", "", 1, "streaming")
	fixtureMessage(files, "empty", "assistant", "", 1, "streaming")
	files.updateMessage("partial", partial, (m) => {
		m.content = { version: 1, parts: [{ type: "text", text: "Durable partial output" }] }
	})
	updateDocument(files.directory, "partial", (chat) => {
		;((chat.state ??= {}).runs ??= {}).interrupted = {
			id: "interrupted",
			kind: "chat",
			refId: "partial",
			status: "running",
			sequenceId: 10,
			createdAt: 1,
			updatedAt: 1,
			error: null,
		}
	})
	recoverFileChats(files, 1000)
	expect(files.messages("partial")).toMatchObject([
		{ id: partial, state: "final", finalized_at: 1000, content: { parts: [{ text: "Durable partial output" }] } },
	])
	expect(files.messages("empty", { includeStreaming: true })).toEqual([])
	expect(readDocument(files.directory, "partial")?.state?.runs?.interrupted).toMatchObject({
		status: "interrupted",
		updatedAt: 1000,
	})
	recoverFileChats(files, 1001)
	expect(files.messages("partial")[0].finalized_at).toBe(1000)
})

it("opens and recovers a user's file history only once", async () => {
	const { FileChatStore, chatStore, chatsDirectory } = await import("./file-store")
	const user = `recovery-${Date.now()}`
	const direct = new FileChatStore(chatsDirectory(user), user)
	fixtureSession(direct, "chat")
	const message = fixtureMessage(direct, "chat", "assistant", "Interrupted output", 1, "streaming")
	const recovered = chatStore(user)
	expect(recovered.messages("chat")[0]).toMatchObject({ id: message, state: "final" })
	const live = fixtureMessage(recovered, "chat", "assistant", "New output", 2, "streaming")
	expect(
		chatStore(user)
			.messages("chat", { includeStreaming: true })
			.find((m) => m.id === live)?.state,
	).toBe("streaming")
})

it("opens healthy history even when another file is damaged, and notices its repair", async () => {
	const { FileChatStore, chatsDirectory, chatStore } = await import("./file-store")
	const { writeFileSync } = await import("node:fs")
	const user = "recovery-with-damaged-file"
	const files = new FileChatStore(chatsDirectory(user), user)
	fixtureSession(files, "healthy")
	fixtureSession(files, "damaged")
	fixtureMessage(files, "healthy", "assistant", "Saved partial", 1, "streaming")
	fixtureMessage(files, "damaged", "assistant", "Recover after repair", 1, "streaming")
	fixtureRunRecord(files, "lost", "Chat damaged", "damaged")
	const original = files.read("damaged")!
	writeFileSync(files.path("damaged"), "bad edit")
	const recovered = chatStore(user)
	expect(recovered.messages("healthy")).toMatchObject([{ state: "final" }])
	expect(recovered.sessions()).toContainEqual(
		expect.objectContaining({ id: "damaged", history_error: expect.any(String) as unknown }),
	)
	expect(() => files.write(original)).toThrow()
	const live = fixtureMessage(recovered, "healthy", "assistant", "Still executing", 2, "streaming")
	writeFileSync(files.path("damaged"), serializeMarkdownChat(original))
	expect(chatStore(user)).toBe(recovered)
	expect(recovered.messages("damaged")).toMatchObject([
		{ state: "final", content: { parts: [{ text: "Recover after repair" }] } },
	])
	expect(recovered.read("damaged")?.state?.runs?.lost).toMatchObject({ status: "interrupted" })
	expect(
		recovered.messages("healthy", { includeStreaming: true }).find((message) => message.id === live)?.state,
	).toBe("streaming")
	expect(recovered.sessions().find((s) => s.id === "damaged")?.history_error).toBeUndefined()
	expect(recovered.sessions().some((session) => session.history_error)).toBe(false)
})
