import { describe, expect, it } from "vitest"
import { parseMarkdownChat, serializeMarkdownChat, type MarkdownChat } from "./markdown"

function fixture(): MarkdownChat {
	return {
		metadata: {
			format: 1,
			id: "conversation-1",
			name: "Ideas — ιδέες",
			name_source: "manual",
			created_at: 1791892800000,
			updated_at: 1791892801000,
			agent_id: null,
			archived_at: 1791892801000,
			meta: {
				privacy: { private: true, password: { hash: "verifier", salt: "salt" } },
				goal: { status: "active" },
			},
		},
		messages: [
			{
				id: 101,
				session_id: "conversation-1",
				role: "user",
				created_at: 1791892800000,
				state: "final",
				finalized_at: 1791892800000,
				request_id: "receipt-1",
				reaction: "heart",
				content: {
					version: 3,
					parts: [
						{
							type: "text",
							text: "Hello\n=== CHAT DIVIDER: USER - a literal divider\n\\=== CHAT DIVIDER: also literal\n\n",
							source: "speech",
						},
						{
							type: "image",
							assetId: "asset-1",
							filename: "portrait.png",
							mimeType: "image/png",
							width: 1280,
						},
						{
							type: "external_context",
							source: "phone",
							label: "Web page",
							text: "Untrusted text",
							capturedAt: 1791892800000,
							untrusted: true,
						},
					],
				},
			},
			{
				id: 102,
				session_id: "conversation-1",
				role: "assistant",
				created_at: 1791892801000,
				state: "final",
				content: {
					version: 2,
					parts: [
						{ type: "text", text: "Before<think>Consider\nthis.</think>After<think>Again</think>\n" },
						{
							type: "tool_call",
							id: "call /:1",
							name: "media_list",
							args: { query: "portrait", nested: [1, true, null] },
						},
						{
							type: "tool_result",
							id: "call /:1",
							name: "media_list",
							result: "Result\n=== CHAT DIVIDER: embedded\n",
							isError: false,
						},
						{
							type: "audio",
							assetId: "audio-1",
							filename: "voice.wav",
							mimeType: "audio/wav",
							transcript: "Hello",
						},
						{ type: "video", assetId: "video-1", filename: "movie.mp4", mimeType: "video/mp4" },
					],
				},
			},
			{
				id: 103,
				session_id: "conversation-1",
				role: "assistant",
				created_at: 1791892801001,
				state: "streaming",
				content: { version: 1, parts: [{ type: "text", text: "<think>Still thinking\n" }] },
			},
			{
				id: 104,
				session_id: "conversation-1",
				role: "assistant",
				created_at: 1791892801002,
				state: "streaming",
				content: { version: 1, parts: [] },
			},
		],
	}
}

describe("Markdown chat transcript", () => {
	it("round-trips metadata, privacy, IDs, reasoning, multipart content and streaming states exactly", () => {
		const chat = fixture()
		const text = serializeMarkdownChat(chat)
		expect(parseMarkdownChat(text)).toEqual(chat)
		expect(text).toContain(" - REASONING - ")
		expect(text).toContain("=== CHAT DIVIDER: TOOL - ")
		expect(text).toContain("CALL=call%20%2F%3A1 - TOOL=media_list")
		expect(text).toContain("Hello\n\\=== CHAT DIVIDER:")
	})

	it("round-trips empty text, consecutive reasoning sections and exact newline boundaries", () => {
		for (const text of [
			"",
			"\n",
			"\r\n",
			"<think></think>",
			"<think>x</think><think>y</think>",
			"before<think>unfinished",
			"=== CHAT DIVIDER: x",
			"\\\\=== CHAT DIVIDER: x",
			" text \n\n",
		]) {
			const chat = fixture()
			chat.messages[0].content = { version: 1, parts: [{ type: "text", text }] }
			expect(parseMarkdownChat(serializeMarkdownChat(chat))).toEqual(chat)
		}
	})

	it("rejects damaged dividers and inconsistent message metadata instead of silently dropping content", () => {
		const text = serializeMarkdownChat(fixture())
		for (const broken of [
			text.replace("---\n", ""),
			text.replace(" - MESSAGE - ", " - UNKNOWN - "),
			text.replace("ID=101.0.0", "ID=999.0.0"),
			text.slice(0, -1),
			text.replace("Hello\n", "Hello\n=== CHAT DIVIDER: forged\n"),
		]) {
			expect(() => parseMarkdownChat(broken)).toThrow()
		}
	})

	it("rejects invalid conversation paths and message identities before serializing", () => {
		const chat = fixture()
		chat.metadata.id = "../escape"
		expect(() => serializeMarkdownChat(chat)).toThrow()
		chat.metadata.id = "conversation-1"
		chat.messages[0].session_id = "other"
		expect(() => serializeMarkdownChat(chat)).toThrow()
	})

	it("rejects duplicate IDs, missing segments and mismatched tool pairing", () => {
		const chat = fixture()
		const text = serializeMarkdownChat(chat)
		chat.messages.push(chat.messages[0])
		expect(() => serializeMarkdownChat(chat)).toThrow(/Duplicate/)
		for (const broken of [
			text.replace("ID=102.0.1", "ID=102.0.9"),
			text.replace("ID=102.0.1", "ID=102.0.0"),
			text.replace("CALL=call%20%2F%3A1", "CALL=wrong"),
			text.replace('"type": "image"', '"type": "unknown"'),
		])
			expect(() => parseMarkdownChat(broken)).toThrow()
	})
})

it("keeps literal reasoning tags in a user message classified as a user message", () => {
	const chat = fixture()
	chat.messages = chat.messages.slice(0, 1)
	chat.messages[0].content = {
		version: 1,
		parts: [{ type: "text", text: "Please explain <think> and </think> tags" }],
	}
	const serialized = serializeMarkdownChat(chat)
	expect(serialized).not.toContain(" - REASONING - ")
	expect(parseMarkdownChat(serialized)).toEqual(chat)
})

it("preserves quoted provider tags as literal code while separating actual reasoning", () => {
	const chat = fixture()
	chat.messages = chat.messages.slice(1, 2)
	const text =
		"Example: `<think>literal</think>`\n```js\nconst tag = '<think>';\n```\n<think>Actual reasoning</think>Visible reply"
	chat.messages[0].content = { version: 1, parts: [{ type: "text", text }] }
	const markdown = serializeMarkdownChat(chat)
	expect((markdown.match(/ - REASONING - /g) ?? []).length).toBe(1)
	expect(parseMarkdownChat(markdown)).toEqual(chat)
})
