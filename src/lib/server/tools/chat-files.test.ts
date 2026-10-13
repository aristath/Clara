import { readFileSync, symlinkSync, unlinkSync } from "node:fs"
import { join } from "node:path"
import { expect, it } from "vitest"
import { fixtureMessage, fixtureSession, testChatFiles } from "../chat/file-test-support"
import { readChatFile, writeChatFile } from "./chat-files"
import { serializeMarkdownChat } from "../chat/markdown"

it("pages the exact Unicode file body without losing characters at byte boundaries", () => {
	const files = testChatFiles()
	fixtureSession(files, "chat")
	fixtureMessage(files, "chat", "user", "🙂α".repeat(600))
	let offset = 0,
		result = ""
	for (;;) {
		const page = readChatFile({ path: "chat.md", offset, max_chars: 1000 }, files, 1300)
		result += page.text
		const next = (page.data as { nextOffset: number | null }).nextOffset
		if (next === null) break
		expect(next).toBeGreaterThan(offset)
		offset = next
	}
	expect(result).toBe(readFileSync(files.path("chat"), "utf8"))
})
it("confines reads and edits to real chat files and rejects stale writes and ID collisions", () => {
	const files = testChatFiles()
	fixtureSession(files, "a")
	fixtureSession(files, "b")
	fixtureMessage(files, "a", "user", "original")
	const foreign = fixtureMessage(files, "b", "user", "private")
	expect(() => readChatFile({ path: "../outside.md" }, files)).toThrow(/inside/)
	symlinkSync(files.path("a"), join(files.directory, "linked.md"))
	expect(() => readChatFile({ path: "linked.md" }, files)).toThrow(/regular/)
	const page = readChatFile({ path: "a.md" }, files),
		hash = (page.data as { sha256: string }).sha256
	const chat = files.read("a")!
	chat.metadata.name = "Edited"
	expect(() =>
		writeChatFile({ path: "a.md", expected_sha256: "old", content: serializeMarkdownChat(chat) }, files),
	).toThrow(/changed/)
	// Remove the deliberately unsafe test link before enumerating real conversations.
	unlinkSync(join(files.directory, "linked.md"))
	writeChatFile({ path: "a.md", expected_sha256: hash, content: serializeMarkdownChat(chat) }, files)
	expect(files.session("a")?.name).toBe("Edited")
	const next = readChatFile({ path: "a.md" }, files)
	chat.messages[0].id = foreign
	expect(() =>
		writeChatFile(
			{
				path: "a.md",
				expected_sha256: (next.data as { sha256: string }).sha256,
				content: serializeMarkdownChat(chat),
			},
			files,
		),
	).toThrow(/unique/)
})
