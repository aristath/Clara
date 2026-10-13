import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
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
		expect(() => files.list()).toThrow(/metadata/)
	})
})
