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
