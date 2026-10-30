import { describe, expect, it } from "vitest"
import { parseMarkdownChat, serializeMarkdownChat, type MarkdownChat } from "./markdown"

function fixture(): MarkdownChat {
	return {
		metadata: {
			format: 2,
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
				created_at: 1791892801000,
				state: "streaming",
				content: { version: 1, parts: [{ type: "text", text: "<think>Still thinking\n" }] },
			},
			{
				id: 104,
				session_id: "conversation-1",
				role: "assistant",
				created_at: 1791892801000,
				state: "streaming",
				content: { version: 1, parts: [] },
			},
		],
	}
}

describe("Markdown chat document", () => {
	it("round-trips complete message blocks, provenance, reasoning, attachments and privacy", () => {
		const chat = fixture()
		const text = serializeMarkdownChat(chat)
		expect(parseMarkdownChat(text)).toEqual(chat)
		expect(text.match(/^<!-- clara:message -->$/gm)).toHaveLength(4)
		expect(text).not.toContain(" - META=")
		expect(text).toContain("Before<think>Consider\nthis.</think>After")
	})
	it("round-trips reserved markers, their escapes, fences, Unicode and exact whitespace", () => {
		for (const text of [
			"",
			"\n",
			"\r\n",
			"<think></think>",
			"before<think>unfinished",
			" text \n\n",
			"<!-- clara:message -->",
			"\\<!-- clara:end-message -->",
			"\\\\<!-- clara:part -->",
			"```json\n<!-- clara:message -->\n{}\n```\nΕλληνικά 🌿",
		]) {
			const chat = fixture()
			chat.messages[0].content = { version: 1, parts: [{ type: "text", text }] }
			expect(parseMarkdownChat(serializeMarkdownChat(chat))).toEqual(chat)
		}
	})
	it("keeps compaction and readable outcomes with the original message", () => {
		const chat = fixture()
		chat.note = "A note\n<!-- clara:message -->"
		chat.state = { read: { throughId: 101, pending: {} } }
		chat.messages[0].compact = {
			version: 4,
			source: "hash",
			messageId: 101,
			methods: ["model"],
			createdAt: 1,
			segments: [
				{ type: "text", text: "A compact paragraph.\n" },
				{ type: "marker", text: '{"kind":"attachment"}' },
			],
		}
		chat.messages[0].actions = {
			job: {
				meta: { id: "job", status: "succeeded" },
				payloads: {
					"result.json": { revision: 2, value: { ok: true, text: "Image created.\n<!-- clara:action -->" } },
				},
			},
		}
		const serialized = serializeMarkdownChat(chat)
		expect(serialized).toContain("A compact paragraph.\n")
		expect(serialized).toContain("Image created.\n")
		expect(parseMarkdownChat(serialized)).toEqual(chat)
	})
	it("reports a malformed metadata block's physical location", () => {
		const text = serializeMarkdownChat(fixture()).replace('"id":101', '"id":')
		expect(() => parseMarkdownChat(text)).toThrow(/message metadata at line/)
		// The next boundary remains independently locatable for repair/chunk readers.
		expect(text.match(/^<!-- clara:message -->$/gm)).toHaveLength(4)
	})
	it("rejects unknown sections, missing boundaries, duplicate identities and invalid parts", () => {
		const text = serializeMarkdownChat(fixture())
		for (const broken of [
			text.replace("clara:chat", "clara:unknown"),
			text.replace("<!-- clara:part -->", "<!-- clara:unknown -->"),
			text.replace("<!-- clara:end-message -->\n", ""),
			text.replace('"id":102', '"id":101'),
			text.replace('"type":"image"', '"type":"unknown"'),
			text.slice(0, -1),
		])
			expect(() => parseMarkdownChat(broken)).toThrow()
	})
	it("validates paths and ownership before serializing", () => {
		const chat = fixture()
		chat.metadata.id = "../escape"
		expect(() => serializeMarkdownChat(chat)).toThrow()
		chat.metadata.id = "conversation-1"
		chat.messages[0].session_id = "other"
		expect(() => serializeMarkdownChat(chat)).toThrow()
	})
})

it("retains separate microphone alternatives through Markdown storage and normalization", () => {
	const chat = fixture()
	const transcriptions = [
		{ deviceId: "jabra", label: "Jabra", text: "Meet Eleni." },
		{ deviceId: "plantronics", label: "Plantronics", text: "Meet Elena." },
	]
	chat.messages[0].content = {
		version: 2,
		parts: [
			{
				type: "text",
				source: "speech",
				text: "Alternative microphone transcriptions of the same spoken message:\n\nJabra: Meet Eleni.\n\nPlantronics: Meet Elena.",
				transcriptions,
			},
		],
	}
	const restored = parseMarkdownChat(serializeMarkdownChat(chat))
	expect(restored.messages[0].content).toEqual(chat.messages[0].content)
})
