import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { afterEach, expect, it, vi } from "vitest"
import { textContent } from "../../../../apps/clara-ui/src/browser/index.js"
import { testChatFiles, fixtureSession } from "./file-test-support"
import { FileChatStore } from "./file-store"
import { readDocument, updateDocument, documentFiles, documentIndex } from "./document"
import { recoverFileChats } from "./recovery"
import { ToolJobStore } from "../tools/jobs/store"
import { closeJobFiles } from "../tools/jobs/files"
afterEach(() => {
	vi.restoreAllMocks()
	closeJobFiles()
})
it("moves the canonical file on archive/restore while retaining contents, state, privacy and ID references", () => {
	const files = testChatFiles()
	fixtureSession(files, "chat")
	const message = files.appendMessage("chat", "user", "Original words")!
	files.update("chat", (chat) => {
		chat.note = "Retained note"
		chat.metadata.meta = { privacy: { private: true }, brain: "main" }
		chat.state = { read: { version: 1, throughId: message.id, pending: {} } }
	})
	const before = files.read("chat")!,
		stale = files.read("chat")!
	files.update("chat", (chat) => {
		chat.metadata.archived_at = 123
	})
	expect(files.path("chat")).toBe(join(files.directory, "archived/chat.md"))
	expect(existsSync(join(files.directory, "chat.md"))).toBe(false)
	const archived = files.read("chat")!
	expect(archived.messages).toEqual(before.messages)
	expect(archived.note).toBe(before.note)
	expect(archived.state).toEqual(before.state)
	expect(archived.metadata.meta).toEqual(before.metadata.meta)
	expect(files.findMessage(message.id)?.chat.metadata.id).toBe("chat")
	expect(documentIndex(files.directory).map((chat) => chat.metadata.id)).toEqual(["chat"])
	expect(() => files.write(stale)).toThrow(/concurrently/)
	files.update("chat", (chat) => {
		chat.metadata.archived_at = null
	})
	expect(files.path("chat")).toBe(join(files.directory, "chat.md"))
	expect(existsSync(join(files.directory, "archived/chat.md"))).toBe(false)
	expect(files.messages("chat")).toEqual(before.messages)
	expect(files.delete("chat")).toBe(true)
})
it("finds accepted and completed actions in an archived chat after a cold reopen", () => {
	const parent = testChatFiles()
	const files = new FileChatStore(join(parent.directory, "chats"), parent.userId)
	fixtureSession(files, "chat")
	const message = files.appendMessage("chat", "assistant", "Reading")!
	const root = join(files.directory, "../actions"),
		store = new ToolJobStore(root)
	const input = {
		name: "read_doc",
		args: { path: "storage.md" },
		callId: "call",
		owner: { userId: files.userId, sessionId: "chat", messageId: message.id, runId: "run", workspace: "/tmp" },
		resources: [],
		dependencies: [],
	}
	const job = store.create(input)
	files.update("chat", (chat) => {
		chat.metadata.archived_at = 123
	})
	closeJobFiles(root)
	const reopened = new ToolJobStore(root)
	expect(reopened.create(input).id).toBe(job.id)
	reopened.finish(job.id, "succeeded", { ok: true, text: "Documentation read" })
	reopened.markDelivered(job.id)
	closeJobFiles(root)
	const completed = new ToolJobStore(root)
	expect(completed.getResult(job.id)?.text).toBe("Documentation read")
	expect(completed.create(input).id).toBe(job.id)
	expect(existsSync(join(files.directory, "chat.md"))).toBe(false)
	expect(files.delete("chat")).toBe(true)
	expect(files.read("chat")).toBeNull()
	closeJobFiles(root)
	const deleted = new ToolJobStore(root)
	expect(deleted.getResult(job.id)).toBeNull()
	expect(() => deleted.create(input)).toThrow(/unavailable/)
	expect(existsSync(join(files.directory, "archived/chat.md"))).toBe(false)
})
it("retains canonical streamed text across moves and completes it in the current folder", () => {
	const files = testChatFiles()
	fixtureSession(files, "chat")
	const message = files.appendMessage("chat", "assistant", "", { state: "streaming" })!
	files.updateMessage("chat", message.id, (message) => {
		message.content = textContent("In progress")
	})
	files.update("chat", (chat) => {
		chat.metadata.archived_at = 123
	})
	expect(files.messages("chat", { includeStreaming: true })[0].content).toEqual(textContent("In progress"))
	expect(readFileSync(files.path("chat"), "utf8")).toContain("In progress")
	files.updateMessage("chat", message.id, (message) => {
		message.state = "final"
	})
	expect(readDocument(files.directory, "chat")?.messages[0].content).toEqual(textContent("In progress"))
	expect(existsSync(join(files.directory, "chat.md"))).toBe(false)
})
it("recovers a move interrupted after its metadata was committed without copying or losing the chat", () => {
	const files = testChatFiles()
	fixtureSession(files, "chat")
	files.appendMessage("chat", "user", "Keep these words")
	// Simulate the exact durable state between metadata publication and rename.
	const path = files.path("chat")
	const original = readFileSync(path, "utf8")
	writeFileSync(path, original.replace('"archived_at":null', '"archived_at":"1970-01-01T00:00:00.123Z"'))
	expect(existsSync(join(files.directory, "chat.md"))).toBe(true)
	const cold = new FileChatStore(files.directory, files.userId, false)
	recoverFileChats(cold)
	expect(documentFiles(files.directory)).toEqual([{ id: "chat", path: join(files.directory, "archived/chat.md") }])
	expect(cold.messages("chat")[0].content).toEqual(textContent("Keep these words"))
})
it.each(["archived", "workers"])(
	"rejects duplicate IDs and symlink %s folders without overwriting either source",
	(folder) => {
		const files = testChatFiles()
		fixtureSession(files, "chat")
		const original = readFileSync(files.path("chat"), "utf8")
		mkdirSync(join(files.directory, folder))
		writeFileSync(join(files.directory, folder, "chat.md"), original)
		expect(() => files.read("chat")).toThrow(/Duplicate conversation/)
		expect(() => documentFiles(files.directory)).toThrow(/Duplicate conversation/)
		expect(readFileSync(join(files.directory, "chat.md"), "utf8")).toBe(original)
		const second = testChatFiles()
		fixtureSession(second, "chat")
		symlinkSync(files.directory, join(second.directory, folder))
		expect(() =>
			second.update("chat", (chat) => {
				chat.metadata.archived_at = 123
			}),
		).toThrow(/symlink/)
	},
)
it("keeps edits to archived documents in their folder", () => {
	const files = testChatFiles()
	fixtureSession(files, "chat")
	files.update("chat", (chat) => {
		chat.metadata.archived_at = 123
	})
	updateDocument(files.directory, "chat", (chat) => {
		chat.note = "Updated after archive"
	})
	expect(files.read("chat")?.note).toBe("Updated after archive")
	expect(existsSync(join(files.directory, "chat.md"))).toBe(false)
})
