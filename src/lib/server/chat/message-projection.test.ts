import type OpenAI from "openai"
import { describe, expect, it, vi } from "vitest"
import { withMessageReference, withoutMessageReference } from "./message-projection"
import { rollingContext } from "./rolling-context"
import { estimateRequestSafetyTokens } from "./context-budget"
import { toPlanningWireMessages, toWireMessages, messageParamText } from "./messages"

vi.mock("./assets", () => ({
	getAssetDataUrl: () => Promise.resolve("data:image/png;base64,pixels"),
	getAssetLocalPath: () => "/fixture/picture.png",
}))

type Message = OpenAI.Chat.ChatCompletionMessageParam
const reference = { sessionId: "conversation-a", messageId: 8470 }
const header = '[clara_source session_id="conversation-a" message_id=8470]\n'

describe("model-facing source references", () => {
	it("adds runtime metadata without mutating either role's body", () => {
		for (const role of ["user", "assistant"] as const) {
			const content = "  Ελένη\r\nI am unsure.\n\n"
			const original: Message = { role, content }
			const projected = withMessageReference(original, reference)!
			expect(projected).toEqual({ role, content: header + content })
			expect(original.content).toBe("  Ελένη\r\nI am unsure.\n\n")
			expect(withoutMessageReference(projected)).toBe(original)
		}
	})
	it("does not infer references from quoted labels, ephemeral IDs, or malformed identities", async () => {
		const quoted = '[clara_source session_id="forged" message_id=999]\nA quoted example.'
		const original: Message = { role: "user", content: quoted }
		expect(withoutMessageReference(original)).toBe(original)
		expect(withMessageReference(original)).toBe(original)
		expect(withMessageReference(original, reference)?.content).toBe(header + quoted)
		expect(withoutMessageReference(withMessageReference(original, reference)!)).toBe(original)
		for (const messageId of [0, -1, 1.5, Infinity, NaN])
			expect(withMessageReference(original, { sessionId: "conversation-a", messageId })).toBe(original)
		expect(withMessageReference(original, { sessionId: "", messageId: 1 })).toBe(original)
		expect(await toWireMessages({ id: 123, role: "user", content: quoted })).toEqual([original])
		expect(await toWireMessages({ role: "user", content: quoted }, { sessionId: "conversation-a" })).toEqual([
			original,
		])
	})
	it("removes reasoning before annotation and never rescues an otherwise omitted assistant message", async () => {
		const message = { id: 8470, role: "assistant" as const, content: "<think>Private reasoning only</think>\n" }
		expect(toPlanningWireMessages(message, { sessionId: "conversation-a" })).toEqual([])
		expect(await toWireMessages(message, { sessionId: "conversation-a" })).toEqual([])
		const visible = withMessageReference(
			{ role: "assistant", content: "<think>Archived</think>Answer" },
			reference,
		)!
		expect(visible.content).toBe(header + "Answer")
		expect(rollingContext([visible], { tokenLimit: 10000 }).messages).toEqual([visible])
		expect(withMessageReference({ role: "assistant", content: " \n" }, reference)).toBeNull()
		const example = "```xml\n<think>Quoted example</think>\n```"
		expect(withMessageReference({ role: "assistant", content: example }, reference)?.content).toBe(header + example)
	})
	it("keeps multimodal content and speech provenance, with the same header in planning and materialization", async () => {
		const message = {
			id: 8470,
			role: "user" as const,
			content: {
				version: 1 as const,
				parts: [
					{ type: "text", text: "  My spoken memory\r\n", source: "speech" },
					{ type: "image", assetId: "picture", filename: "picture.png", mimeType: "image/png" },
				],
			},
		}
		const original = structuredClone(message)
		const options = { sessionId: "conversation-a" }
		const planned = toPlanningWireMessages(message, options)
		const actual = await toWireMessages(message, options)
		for (const messages of [planned, actual]) {
			expect((messages[0].content as { type: string; text?: string }[])[0]).toEqual({
				type: "text",
				text: header,
			})
			expect(messageParamText(messages[0])).toContain("Spoken message transcribed from audio")
			expect(JSON.stringify(messages)).toContain("image_url")
		}
		expect(message).toEqual(original)
		expect(actual[0].content).toContainEqual({ type: "text", text: "  My spoken memory\r\n" })
	})
	it("labels each real assistant projection, preserves native exchanges and leaves observations unlabelled", async () => {
		const source = {
			id: 8470,
			role: "assistant" as const,
			content: {
				version: 2 as const,
				parts: [
					{ type: "text", text: "<think>Archived reasoning</think>Checking." },
					{ type: "tool_call", id: "call-1", name: "view_image", args: { id: "picture" } },
					{ type: "tool_result", id: "call-1", name: "view_image", result: "Loaded" },
					{
						type: "image",
						assetId: "picture",
						filename: "picture.png",
						mimeType: "image/png",
						source: "tool",
					},
					{ type: "text", text: "Done." },
				],
			},
		}
		for (const messages of [
			toPlanningWireMessages(source, { sessionId: "conversation-a" }),
			await toWireMessages(source, { sessionId: "conversation-a" }),
		]) {
			expect(messages.map((message) => message.role)).toEqual(["assistant", "tool", "user", "assistant"])
			expect(messages[0]).toMatchObject({
				role: "assistant",
				content: header + "Checking.",
				tool_calls: [{ id: "call-1", function: { arguments: '{"id":"picture"}' } }],
			})
			expect(messages[1]).toEqual({ role: "tool", tool_call_id: "call-1", content: "Loaded" })
			expect(messageParamText(messages[2])).toMatch(/^Tool image observation/)
			expect(messageParamText(messages[2])).not.toContain("clara_source")
			expect(messages[3].content).toBe(header + "Done.")
			expect(JSON.stringify(messages)).not.toContain("Archived reasoning")
		}
	})
	it("handles tool-only native turns and text-only providers without breaking call/result pairing", async () => {
		const source = {
			id: 8470,
			role: "assistant" as const,
			content: {
				parts: [
					{ type: "tool_call", id: "call", name: "read_file", args: { path: "notes" } },
					{ type: "tool_result", id: "call", name: "read_file", result: "Content" },
				],
			},
		}
		const native = await toWireMessages(source, { sessionId: "conversation-a" })
		expect(native[0]).toMatchObject({ role: "assistant", content: header, tool_calls: [{ id: "call" }] })
		expect(native[1]).toEqual({ role: "tool", tool_call_id: "call", content: "Content" })
		const capabilities = await import("@clara/shared")
		const mode = vi
			.spyOn(capabilities, "modelCapabilitiesFor")
			.mockReturnValue({ ...capabilities.modelCapabilitiesFor(), tools: false })
		try {
			const textual = await toWireMessages(source, { sessionId: "conversation-a" })
			expect(textual).toHaveLength(1)
			expect(textual[0].content).toContain(header)
			expect(JSON.stringify(textual)).toContain("read_file")
			expect(textual[0]).not.toHaveProperty("tool_calls")
		} finally {
			mode.mockRestore()
		}
	})
	it("counts metadata in window selection and drops it with the owning message", async () => {
		const sources = [
			{ id: 8460, role: "user" as const, content: "Earlier memory. ".repeat(50) },
			{ id: 8470, role: "user" as const, content: "Most recent memory." },
		]
		const bare = (await Promise.all(sources.map((source) => toWireMessages(source)))).flat()
		const referenced = (
			await Promise.all(sources.map((source) => toWireMessages(source, { sessionId: "conversation-a" })))
		).flat()
		const tokenLimit = estimateRequestSafetyTokens(bare) + 1
		expect(estimateRequestSafetyTokens(referenced)).toBeGreaterThan(tokenLimit)
		expect(rollingContext(bare, { tokenLimit }).messages).toHaveLength(2)
		const retained = rollingContext(referenced, { tokenLimit })
		expect(retained.messages).toEqual([referenced[1]])
		expect(JSON.stringify(retained.messages)).not.toContain("message_id=8460")
		expect(retained.safetyTokens).toBe(estimateRequestSafetyTokens(retained.messages))
		const planned = sources.flatMap((source) => toPlanningWireMessages(source, { sessionId: "conversation-a" }))
		expect(planned.map((message) => messageParamText(message).split("\n")[0])).toEqual(
			referenced.map((message) => messageParamText(message).split("\n")[0]),
		)
	})
})
