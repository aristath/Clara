import { expect, it } from "vitest"
import { join } from "node:path"
import { readChatRecord, writeChatRecord } from "./file-records"
import { fixtureMessage, fixtureSession, testChatFiles } from "./file-test-support"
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
	const path = join(files.directory, ".runs", "interrupted.json")
	writeChatRecord(path, {
		id: "interrupted",
		kind: "chat",
		refId: "partial",
		status: "running",
		sequenceId: 10,
		createdAt: 1,
		updatedAt: 1,
		error: null,
	})
	recoverFileChats(files, 100)
	expect(files.messages("partial")).toMatchObject([
		{ id: partial, state: "final", finalized_at: 100, content: { parts: [{ text: "Durable partial output" }] } },
	])
	expect(files.messages("empty", { includeStreaming: true })).toEqual([])
	expect(readChatRecord(path)).toMatchObject({ status: "interrupted", updatedAt: 100 })
	recoverFileChats(files, 101)
	expect(files.messages("partial")[0].finalized_at).toBe(100)
})

it("opens and recovers a user's file history without opening SQLite, only once", async () => {
	const { FileChatStore, chatStore, chatsDirectory } = await import("./file-store")
	const { existsSync } = await import("node:fs")
	const { userDataDir } = await import("../core/users")
	const user = `recovery-${Date.now()}`
	const direct = new FileChatStore(chatsDirectory(user), user)
	fixtureSession(direct, "chat")
	const message = fixtureMessage(direct, "chat", "assistant", "Interrupted output", 1, "streaming")
	expect(existsSync(join(userDataDir(user), ".state.sqlite"))).toBe(false)
	const recovered = chatStore(user)
	expect(recovered.messages("chat")[0]).toMatchObject({ id: message, state: "final" })
	expect(existsSync(join(userDataDir(user), ".state.sqlite"))).toBe(false)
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
	const original = files.read("damaged")!
	writeFileSync(files.path("damaged"), "bad edit")
	const recovered = chatStore(user)
	expect(recovered.messages("healthy")).toMatchObject([{ state: "final" }])
	expect(recovered.sessions()).toContainEqual(
		expect.objectContaining({ id: "damaged", history_error: expect.any(String) as unknown }),
	)
	files.write(original)
	expect(recovered.sessions().find((s) => s.id === "damaged")?.history_error).toBeUndefined()
	expect(recovered.hasUnreadableChats()).toBe(false)
})
