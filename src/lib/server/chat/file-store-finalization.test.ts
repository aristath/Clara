import { expect, it, vi } from "vitest"
import { testChatFiles, fixtureSession, fixtureMessage } from "./file-test-support"
import { onChatMessageFinalized } from "./file-store"

it("notifies activation for finalized messages, excluding streaming chunks and archive maintenance", () => {
	const files = testChatFiles()
	fixtureSession(files, "chat")
	const existing = fixtureMessage(files, "chat", "user", "Stored message")
	const changed = vi.fn()
	const unsubscribe = onChatMessageFinalized(changed)
	try {
		fixtureSession(files, "empty")
		files.update("chat", (chat) => {
			chat.metadata.name = "New name"
		})
		files.updateMessage("chat", existing, (message) => {
			message.reaction = "heart"
		})
		const streaming = fixtureMessage(files, "chat", "assistant", "Initial", 2, "streaming")
		files.updateMessage("chat", streaming, (message) => {
			message.content.parts = [{ type: "text", text: "More output" }]
		})
		expect(changed).not.toHaveBeenCalled()
		files.updateMessage("chat", streaming, (message) => {
			message.state = "final"
		})
		expect(changed).toHaveBeenCalledExactlyOnceWith(files, "chat")
		fixtureMessage(files, "chat", "user", "Sent message")
		expect(changed).toHaveBeenCalledTimes(2)
		files.deleteMessage("chat", existing)
		files.delete("chat")
		expect(changed).toHaveBeenCalledTimes(2)
	} finally {
		unsubscribe()
	}
})
