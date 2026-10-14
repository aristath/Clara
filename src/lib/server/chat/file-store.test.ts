import { existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import { FileChatStore } from "./file-store"
import type { FileChatMetadata } from "./markdown"

const directories: string[] = []
afterEach(() => {
	for (const dir of directories.splice(0)) rmSync(dir, { recursive: true, force: true })
})
function store() {
	const directory = mkdtempSync(join(tmpdir(), "clara-file-chats-"))
	directories.push(directory)
	return new FileChatStore(directory, "test-user")
}
function metadata(id = "chat-1"): FileChatMetadata {
	return {
		format: 1,
		id,
		name: "A chat",
		name_source: "manual",
		created_at: 1000,
		updated_at: 1000,
		agent_id: null,
		archived_at: null,
		meta: {},
	}
}

describe("FileChatStore", () => {
	it("stores directly in Markdown and sees file edits without a database or stale cache", () => {
		const files = store()
		files.create(metadata())
		expect(files.list()).toHaveLength(1)
		files.update("chat-1", (chat) => {
			chat.messages.push({
				id: 1,
				session_id: "chat-1",
				role: "user",
				created_at: 1001,
				state: "final",
				content: { version: 1, parts: [{ type: "text", text: "Hello" }] },
			})
		})
		expect(files.findMessage(1)?.message.content.parts[0]).toEqual({ type: "text", text: "Hello" })
		const path = files.path("chat-1")
		writeFileSync(path, readFileSync(path, "utf8").replace("Hello", "Edited directly"))
		expect(files.findMessage(1)?.message.content.parts[0]).toEqual({ type: "text", text: "Edited directly" })
		expect(files.delete("chat-1")).toBe(true)
		expect(files.delete("chat-1")).toBe(false)
	})

	it("keeps a valid transcript when an update fails and refuses accidental overwrites", () => {
		const files = store()
		files.create(metadata())
		const original = readFileSync(files.path("chat-1"), "utf8")
		expect(() => files.create(metadata())).toThrow(/already exists/)
		expect(() =>
			files.update("chat-1", (chat) => {
				chat.metadata.id = "different"
			}),
		).toThrow()
		expect(readFileSync(files.path("chat-1"), "utf8")).toBe(original)
	})

	it("rejects path traversal, symlink files, symlink roots and mismatched file identities", () => {
		const files = store()
		expect(() => files.read("../outside")).toThrow()
		files.create(metadata())
		symlinkSync(files.path("chat-1"), files.path("linked"))
		expect(() => files.read("linked")).toThrow(/regular files/)
		expect(() => files.write({ metadata: metadata("linked"), messages: [] })).toThrow(/regular files/)
		const rootLink = join(files.directory, "root-link")
		symlinkSync(files.directory, rootLink)
		expect(() => new FileChatStore(rootLink).list()).toThrow(/real directory/)
		writeFileSync(files.path("wrong"), readFileSync(files.path("chat-1")))
		expect(() => files.read("wrong")).toThrow(/filename/)
	})

	it("surfaces corrupt files instead of treating conversations as missing", () => {
		const files = store()
		writeFileSync(files.path("broken"), "not a valid chat")
		expect(files.list()).toEqual([])
		expect(() => files.read("broken")).toThrow(/metadata/)
		expect(() => files.list({ strict: true })).toThrow(/metadata/)
		expect(files.sessions()).toMatchObject([
			{ id: "broken", history_error: expect.stringContaining("needs repair") as unknown },
		])
	})

	it("allocates stable global message IDs across conversations and store instances, preserving receipts", () => {
		const files = store()
		files.create(metadata())
		files.create(metadata("chat-2"))
		files.update("chat-1", (chat) => {
			chat.messages.push({
				id: 9000,
				session_id: "chat-1",
				role: "user",
				created_at: 1000,
				state: "final",
				content: { version: 1, parts: [{ type: "text", text: "Migrated" }] },
			})
		})
		const first = files.appendMessage("chat-1", "user", "New message", { requestId: "request-1" })!
		expect(first.id).toBe(9001)
		expect(files.appendMessage("chat-1", "user", "New message", { requestId: "request-1" })!.id).toBe(9001)
		expect(() => files.appendMessage("chat-1", "user", "Different message", { requestId: "request-1" })).toThrow(
			/receipt/,
		)
		const reloaded = new FileChatStore(files.directory, files.userId)
		const second = reloaded.appendMessage("chat-2", "assistant", "", { state: "streaming" })!
		expect(second.id).toBe(9002)
		expect(reloaded.messages("chat-2")).toEqual([])
		reloaded.updateMessage(
			"chat-2",
			second.id,
			(message) => {
				message.content = { version: 1, parts: [{ type: "text", text: "Final reply" }] }
				message.state = "final"
				message.finalized_at = 2000
			},
			2000,
		)
		expect(reloaded.messages("chat-2")).toHaveLength(1)
		expect(reloaded.session("chat-2")?.updated_at).toBe(2000)
		expect(reloaded.deleteMessage("chat-2", second.id)).toBe(true)
		expect(reloaded.appendMessage("chat-2", "user", "Next")!.id).toBe(9003)
	})

	it("rejects message identity changes without altering the transcript", () => {
		const files = store()
		files.create(metadata())
		const message = files.appendMessage("chat-1", "user", "Original")!
		expect(() =>
			files.updateMessage("chat-1", message.id, (message) => {
				message.id = 99
			}),
		).toThrow(/identity/)
		expect(files.messages("chat-1")[0].id).toBe(message.id)
	})

	it("persists streamed chunks in a small Markdown file and merges them into the archive on completion", () => {
		const files = store()
		files.create(metadata())
		files.appendMessage("chat-1", "user", "Question")
		const assistant = files.appendMessage("chat-1", "assistant", "", { state: "streaming" })!
		const original = readFileSync(files.path("chat-1"), "utf8")
		for (let index = 0; index < 10; index++)
			files.updateMessage("chat-1", assistant.id, (message) => {
				message.content = { version: 1, parts: [{ type: "text", text: "word ".repeat(index + 1) }] }
			})
		expect(readFileSync(files.path("chat-1"), "utf8")).toBe(original)
		const reloaded = new FileChatStore(files.directory)
		expect(reloaded.messages("chat-1", { includeStreaming: true })[1].content.parts[0]).toEqual({
			type: "text",
			text: "word ".repeat(10),
		})
		// Steering can append a user message while output continues to the earlier assistant.
		files.appendMessage("chat-1", "user", "A correction")
		files.updateMessage("chat-1", assistant.id, (message) => {
			message.state = "final"
			message.finalized_at = 3000
		})
		expect(files.messages("chat-1").map((message) => message.role)).toEqual(["user", "assistant", "user"])
		expect(files.messages("chat-1")[1].content.parts[0]).toEqual({ type: "text", text: "word ".repeat(10) })
		expect(existsSync(join(files.directory, ".live", "chat-1.md"))).toBe(false)
	})

	it("ignores a stale live file left behind after the finalized archive was committed", () => {
		const files = store()
		files.create(metadata())
		const assistant = files.appendMessage("chat-1", "assistant", "Reply", { state: "streaming" })!
		const livePath = join(files.directory, ".live", "chat-1.md")
		const stale = readFileSync(livePath, "utf8")
		files.updateMessage("chat-1", assistant.id, (message) => {
			message.state = "final"
		})
		writeFileSync(livePath, stale)
		files.updateMessage("chat-1", assistant.id, (message) => {
			message.content.parts.push({ type: "text", text: "Later tool delivery" })
		})
		expect(files.messages("chat-1")[0].content.parts).toHaveLength(2)
		expect(files.messages("chat-1")[0].state).toBe("final")
	})
})

it("exposes a stable cheap revision and detects external edits without metadata timestamp changes", () => {
	const files = store()
	files.create(metadata())
	const revision = files.historyRevision("chat-1")
	expect(revision).toBe(files.historyRevision("chat-1"))
	const path = files.path("chat-1"),
		text = readFileSync(path, "utf8")
	writeFileSync(path, text.replace("A chat", "New chat"))
	expect(files.historyRevision("chat-1")).not.toBe(revision)
	expect(files.historyRevision("missing")).toBeNull()
})
