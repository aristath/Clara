import { expect, it } from "vitest"
import { conversationQuery } from "./conversation-engine"
import { searchPreviousChats } from "./search"
import type { FileChatStore } from "./file-store"
import type { Settings } from "../../../../apps/clara-ui/src/browser/index.js"

it("returns empty searches without inspecting conversation storage", async () => {
	const files = {
		list: () => {
			throw new Error("must not read storage")
		},
	} as unknown as FileChatStore
	expect(await searchPreviousChats({} as Settings, "?!", { files })).toEqual([])
})

it("keeps large Unicode responses intact across the pipe boundary", () => {
	const text = "🌿\u2028\u2029\n".repeat(20000)
	expect(
		conversationQuery({
			op: "search-text",
			content: { version: 1, parts: [{ type: "text", text }] },
			role: "user",
		}),
	).toBe(text)
})

it("returns Unicode snippets with character offsets instead of UTF-16 offsets", () => {
	const text = "🙂".repeat(100) + "target"
	expect(conversationQuery({ op: "file-search", text, query: "target", limit: 20 })).toEqual([
		{ offset: 20, text: "🙂".repeat(80) + "target" },
	])
	expect(conversationQuery({ op: "file-search", text, query: "missing", limit: 20 })).toEqual([])
})

it("preserves JavaScript's reserved-marker escaping after every line separator", () => {
	const base = {
		metadata: {
			format: 2,
			id: "chat",
			name: "Chat",
			name_source: "manual",
			created_at: 1000,
			updated_at: 1000,
			agent_id: null,
			archived_at: null,
			meta: {},
		},
		messages: [
			{
				id: 1,
				session_id: "chat",
				role: "user",
				state: "final",
				created_at: 1000,
				content: { version: 1, parts: [{ type: "text", text: "" }] },
			},
		],
	}
	for (const separator of ["\n", "\r", "\u2028", "\u2029"]) {
		const text = `before${separator}<!-- clara:message -->\n{}\n${separator}\\<!-- clara:part -->`
		base.messages[0].content = { version: 1, parts: [{ type: "text", text }] }
		const encoded = conversationQuery<string>({ op: "serialize", chat: base })
		expect(encoded).toContain(text.replace(/^(\\*)<!-- clara:/gm, "\\$1<!-- clara:"))
		const decoded = conversationQuery<{ messages: { content: { parts: { text: string }[] } }[] }>({
			op: "parse",
			text: encoded,
		})
		expect(decoded.messages[0].content.parts[0].text).toBe(text)
	}
})
