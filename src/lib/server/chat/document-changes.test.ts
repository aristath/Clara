import { expect, it } from "vitest"
import { readFileSync, writeFileSync } from "node:fs"
import { createHash } from "node:crypto"
import { applyDocumentChanges, documentChanges } from "./document-changes"
import { fixtureSession, testChatFiles } from "./file-test-support"
import { documentSnapshot, readDocument, writeDocument, observeDocument } from "./document"
import { parseMarkdownChat } from "./markdown"

it("retains exact JSON property order, array edits, deletions and prototype-named fields", () => {
	const pairs: [unknown, unknown][] = [
		[
			{ a: 1, b: { large: "unchanged", x: 2 } },
			{ a: 2, b: { large: "unchanged", x: 3 } },
		],
		[
			{ a: 1, b: 2 },
			{ b: 2, a: 1 },
		],
		[[{ a: 1 }, { b: 2 }], [{ a: 3 }]],
		[[1], [1, 2, { new: true }]],
		[
			{ a: 1, b: null },
			{ a: null, c: false },
		],
		[JSON.parse('{"nested":{}}'), JSON.parse('{"nested":{"__proto__":{"value":1},"constructor":{"prototype":2}}}')],
	]
	for (const [before, after] of pairs) {
		const original = JSON.stringify(before)
		const changes = documentChanges(before, after)
		const applied = applyDocumentChanges(structuredClone(before), changes)
		expect(JSON.stringify(applied)).toBe(JSON.stringify(after))
		expect(JSON.stringify(before)).toBe(original)
	}
})

it("does not resend unchanged message bodies for metadata edits", () => {
	const before = { metadata: { name: "old" }, messages: [{ text: "large-body ".repeat(100000) }] }
	const after = structuredClone(before)
	after.metadata.name = "new"
	const changes = documentChanges(before, after)
	expect(JSON.stringify(changes)).not.toContain("large-body")
	expect(applyDocumentChanges(structuredClone(before), changes)).toEqual(after)
})

it("cached canonical documents match a fresh parse after edits and normalization", () => {
	const files = testChatFiles()
	fixtureSession(files, "chat")
	files.appendMessage("chat", "user", "Exact text", { now: 1 })
	files.update("chat", (chat) => {
		chat.note = "Retained note"
	})
	files.update("chat", (chat) => {
		chat.state = { read: { version: 1, throughId: 0, pending: {} } }
		chat.messages.push({
			id: 99,
			session_id: "chat",
			role: "assistant",
			created_at: 2,
			state: "final",
			content: { version: 1, parts: [{ type: "text", text: "Reply", source: "speech" }] },
		})
	})
	expect(JSON.stringify(documentSnapshot(files.directory, "chat"))).toBe(
		JSON.stringify(parseMarkdownChat(readFileSync(files.path("chat"), "utf8"))),
	)
	files.deleteMessage("chat", 99)
	expect(JSON.stringify(documentSnapshot(files.directory, "chat"))).toBe(
		JSON.stringify(parseMarkdownChat(readFileSync(files.path("chat"), "utf8"))),
	)
})

it("rejects stale edits and supports explicit repair when the observed source cannot be parsed", () => {
	const files = testChatFiles()
	fixtureSession(files, "chat")
	files.appendMessage("chat", "user", "Original", { now: 1 })
	const stale = readDocument(files.directory, "chat")!
	const path = files.path("chat"),
		original = readFileSync(path, "utf8")
	writeFileSync(path, original.replace('"name":"chat"', '"name":"External"'))
	stale.note = "Stale update"
	expect(() => writeDocument(files.directory, stale)).toThrow(/concurrently/)
	const current = readDocument(files.directory, "chat")!
	const damaged = readFileSync(path, "utf8").replace('"role":"user"', '"role":')
	writeFileSync(path, damaged)
	observeDocument(current, files.historyRevision("chat")!)
	writeDocument(files.directory, current, false, createHash("sha256").update(damaged).digest("hex"))
	expect(readDocument(files.directory, "chat")?.metadata.name).toBe("External")
})

it("caches the UTF-8 text actually published to disk", () => {
	const files = testChatFiles()
	fixtureSession(files, "chat")
	files.appendMessage("chat", "user", "Unpaired surrogate: \ud800", { now: 1 })
	files.update("chat", (chat) => {
		chat.note = "Unpaired surrogate: \udfff"
	})
	expect(JSON.stringify(documentSnapshot(files.directory, "chat"))).toBe(
		JSON.stringify(parseMarkdownChat(readFileSync(files.path("chat"), "utf8"))),
	)
	expect(files.read("chat")?.note).toBe("Unpaired surrogate: \ufffd")
})
