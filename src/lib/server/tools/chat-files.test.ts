import { beforeEach } from "vitest"
import { enableTestCoreEffects } from "../../../server/test-core-owner"
import { CLARA_DIR } from "../core/paths"
beforeEach(() => enableTestCoreEffects(CLARA_DIR))
import { readFileSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { expect, it } from "vitest"
import { fixtureMessage, fixtureSession, testChatFiles } from "../chat/file-test-support"
import { readChatFile, writeChatFile } from "./chat-files"
import { parseMarkdownChat, serializeMarkdownChat } from "../chat/markdown"
import { readContextSnapshot, saveContextSnapshot } from "../chat/context-snapshot"
import type { ChatContextSnapshot } from "../../../../apps/clara-ui/src/browser/index.js"
import { conversationTool } from "../chat/tool-application"

it("lists and searches canonical IDs in locale order", () => {
	const files = testChatFiles()
	const ids = ["_chat", "-chat", "a", "A", "a-1", "a_1", "a1", "A1", "b", "B", "b10", "b2", "0", "9"]
	for (const id of ids) fixtureSession(files, id, "Shared searchable title")
	const ordered = ids.toSorted((a, b) => a.localeCompare(b)).map((id) => `${id}.md`)
	const listed = JSON.parse(conversationTool("chat_list_files", {}, {}, files).text) as { path: string }[]
	expect(listed.map((row) => row.path)).toEqual(ordered)
	const found = JSON.parse(
		conversationTool("chat_search_files", { query: "Shared searchable title", limit: 2 }, {}, files).text,
	) as { path: string }[]
	expect(found.map((row) => row.path)).toEqual(ordered.slice(0, 2))
})

it("pages the exact Unicode file body without losing characters at byte boundaries", () => {
	const files = testChatFiles()
	fixtureSession(files, "chat")
	fixtureMessage(files, "chat", "user", "🙂α".repeat(600))
	let offset = 0,
		result = ""
	for (;;) {
		const page = readChatFile({ path: "chat.md", offset, max_chars: 1000 }, files, 1300)
		result += page.text
		const next = (
			page.data as {
				nextOffset: number | null
			}
		).nextOffset
		if (next === null) break
		expect(next).toBeGreaterThan(offset)
		offset = next
	}
	expect(result).toBe(readFileSync(files.path("chat"), "utf8"))
})
it("confines reads and edits to real chat files and rejects stale writes and ID collisions", async () => {
	const files = testChatFiles()
	fixtureSession(files, "a")
	fixtureSession(files, "b")
	fixtureMessage(files, "a", "user", "original")
	const foreign = fixtureMessage(files, "b", "user", "private")
	expect(() => readChatFile({ path: "../outside.md" }, files)).toThrow(/inside/)
	symlinkSync(files.path("a"), join(files.directory, "linked.md"))
	expect(() => readChatFile({ path: "linked.md" }, files)).toThrow(/regular/)
	const page = readChatFile({ path: "a.md" }, files),
		hash = (
			page.data as {
				sha256: string
			}
		).sha256
	const chat = files.read("a")!
	chat.metadata.name = "Edited"
	await expect(
		writeChatFile({ path: "a.md", expected_sha256: "old", content: serializeMarkdownChat(chat) }, files),
	).rejects.toThrow(/changed/)
	// Remove the deliberately unsafe test link before enumerating real conversations.
	unlinkSync(join(files.directory, "linked.md"))
	await writeChatFile({ path: "a.md", expected_sha256: hash, content: serializeMarkdownChat(chat) }, files)
	expect(files.session("a")?.name).toBe("Edited")
	const next = readChatFile({ path: "a.md" }, files)
	chat.messages[0].id = foreign
	await expect(
		writeChatFile(
			{
				path: "a.md",
				expected_sha256: (
					next.data as {
						sha256: string
					}
				).sha256,
				content: serializeMarkdownChat(chat),
			},
			files,
		),
	).rejects.toThrow(/unique/)
})
it("reads and edits one complete message without replacing the rest of the chat", async () => {
	const files = testChatFiles()
	fixtureSession(files, "chat")
	const first = fixtureMessage(files, "chat", "user", "First original")
	const second = fixtureMessage(files, "chat", "assistant", "Second original")
	files.update("chat", (chat) => {
		chat.note = "Keep this note"
	})
	const page = readChatFile({ path: "chat.md", message_id: second }, files)
	const selected = parseMarkdownChat(page.text)
	expect(selected.messages.map((message) => message.id)).toEqual([second])
	expect(page.text).not.toContain("First original")
	selected.messages[0].content.parts = [{ type: "text", text: "A corrected response" }]
	await writeChatFile(
		{
			path: "chat.md",
			message_id: second,
			content: serializeMarkdownChat(selected),
			expected_sha256: (
				page.data as {
					sha256: string
				}
			).sha256,
		},
		files,
	)
	expect(files.read("chat")?.note).toBe("Keep this note")
	expect(files.messages("chat")[0].id).toBe(first)
	expect(files.messages("chat")[0].content.parts[0]).toEqual({ type: "text", text: "First original" })
	expect(files.messages("chat")[1].content.parts[0]).toEqual({ type: "text", text: "A corrected response" })
})
it("reads good messages beside damaged metadata and repairs only through an explicit current-file hash", async () => {
	const files = testChatFiles()
	fixtureSession(files, "chat")
	const first = fixtureMessage(files, "chat", "user", "First original")
	const second = fixtureMessage(files, "chat", "assistant", "Second original")
	const third = fixtureMessage(files, "chat", "user", "Third original")
	const original = readFileSync(files.path("chat"), "utf8")
	saveContextSnapshot(files.directory, "chat", {
		source: "sent",
		capturedAt: 100,
		runId: "run",
		requestIndex: 1,
		request: { model: "fixture", messages: [{ role: "user", content: "Old cached context" }], tools: [] },
	} satisfies ChatContextSnapshot)
	writeFileSync(files.path("chat"), original.replace(`"id":${second}`, `"id":`))
	const raw = readChatFile({ path: "chat.md" }, files)
	expect(raw.data).toHaveProperty("history_error")
	const selected = readChatFile({ path: "chat.md", message_id: third }, files)
	expect(parseMarkdownChat(selected.text).messages.map((message) => message.id)).toEqual([third])
	expect(selected.text).toContain("Third original")
	await writeChatFile(
		{
			path: "chat.md",
			content: original,
			expected_sha256: (
				raw.data as {
					sha256: string
				}
			).sha256,
		},
		files,
	)
	expect(files.messages("chat").map((message) => message.id)).toEqual([first, second, third])
	expect(files.session("chat")?.history_error).toBeUndefined()
	expect(readContextSnapshot(files.directory, "chat")).toBeNull()
})
it("reads and edits archived message blocks through owned canonical paths", async () => {
	const files = testChatFiles()
	fixtureSession(files, "chat")
	const message = fixtureMessage(files, "chat", "user", "Archived original")
	files.update("chat", (chat) => {
		chat.metadata.archived_at = 123
	})
	const read = readChatFile({ path: "archived/chat.md", message_id: message }, files)
	expect(read.data).toHaveProperty("path", "archived/chat.md")
	const edited = parseMarkdownChat(read.text)
	edited.messages[0].content.parts = [{ type: "text", text: "Archived correction" }]
	await writeChatFile(
		{
			path: "archived/chat.md",
			message_id: message,
			expected_sha256: read.data?.sha256,
			content: serializeMarkdownChat(edited),
		},
		files,
	)
	expect(files.messages("chat")[0].content.parts[0]).toEqual({ type: "text", text: "Archived correction" })
	expect(readChatFile({ path: "chat.md" }, files).data).toHaveProperty("path", "archived/chat.md")
	expect(() => readChatFile({ path: "archived/../../outside.md" }, files)).toThrow(/inside/)
	expect(() => readChatFile({ path: "other/chat.md" }, files)).toThrow(/Only chat/)
})
