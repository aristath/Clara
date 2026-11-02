import { expect, it } from "vitest"
import { rollingContext } from "./rolling-context"
import { recollectionMessage } from "./related-memories"
import { compactSegments, compactSource } from "./compact-view"
import { compactMessage } from "./compaction"
import { resolveEffectiveContextWindow } from "./context-budget"
import { contextCall } from "./context-engine.ts"
import { withMessageReference } from "./message-projection"
import { boundModelToolMessages } from "./request-budget"

it("retains every occurrence of the latest user object and discards symbol-tagged old recollections", () => {
	const user = { role: "user" as const, content: "Current" }
	const memory = recollectionMessage(1, { id: "m", score: 1, content: "Prior injected data" })
	Object.assign(memory, { role: "assistant", name: "changed" })
	const selected = rollingContext([user, { role: "assistant", content: "word ".repeat(1000) }, memory, user], {
		tokenLimit: 500,
	})
	expect(selected.messages).toEqual([user, user])
	expect(selected.messages[0]).toBe(user)
	expect(selected.messages[1]).toBe(user)
	expect(selected.sourceMessages).toEqual([user, user])
})
it("preserves undefined fields when stripping archived thinking", () => {
	const source = { role: "assistant" as const, content: "A<think>private</think>B", custom: undefined }
	const selected = rollingContext([source, { role: "user", content: "Next" }], { tokenLimit: 1000 })
	expect(selected.messages[0]).toEqual({ ...source, content: "AB" })
	expect(Object.hasOwn(selected.messages[0], "custom")).toBe(true)
})

it("keeps an absent assistant content field distinct from explicit null during source tagging", () => {
	const message = { role: "assistant" as const }
	const reference = { sessionId: "s", messageId: 1 }
	expect(withMessageReference(message, reference)).toBe(message)
	expect(withMessageReference({ ...message, content: null }, reference)).toBeNull()
})
it("drops whitespace-only spans separately around reasoning while retaining literal user text", () => {
	const content = " \n<think>private</think>Alpha<think>private</think> \n"
	expect(compactSegments({ role: "assistant", content })).toEqual([{ type: "text", text: "Alpha" }])
	expect(compactSegments({ role: "user", content })).toEqual([{ type: "text", text: content }])
})
it("retains initial compaction spans across awaits and snapshots reused model replies", async () => {
	const message = {
		id: 1,
		role: "assistant" as const,
		content: {
			parts: [
				{ type: "text", text: "first word ".repeat(30) },
				{ type: "tool_call", id: "c", name: "read", args: {} },
				{ type: "text", text: "second word ".repeat(30) },
			],
		},
	}
	const original = structuredClone(message)
	const reply = { output: "First.", finish_reason: "stop" }
	let calls = 0
	const record = await compactMessage(
		message,
		{
			subconcious: () => {
				if (++calls === 2) {
					reply.output = "Second."
					message.content.parts[0].text = "Edited"
				}
				return Promise.resolve(reply)
			},
		},
		new AbortController().signal,
	)
	expect(calls).toBe(2)
	expect(record.segments.filter((s) => s.type === "text").map((s) => s.text)).toEqual(["First.", "Second."])
	expect(record.source).toBe(compactSource(message))
	expect(record.source).not.toBe(compactSource(original))
})
it("preserves fractional capacity precedence, accepts equivalent numeric configuration, and cleans Unicode-spaced wrappers", () => {
	expect(resolveEffectiveContextWindow(10, 0.5)).toBe(10)
	expect(resolveEffectiveContextWindow(0.5, 10)).toBe(0)
	expect(contextCall("window", ["8192", 16384])).toBe(8192)
	expect(contextCall("clean-compact", ["Here is a shorter version\u00a0:\ufeff“Gist.”"])).toBe("Gist.")
})

it("preserves omitted argument references when the supplied tool-result budget is NaN", () => {
	const messages = [
		{
			role: "assistant" as const,
			content: null,
			tool_calls: [{ id: "c", type: "function" as const, function: { name: "read", arguments: "{}" } }],
		},
	]
	const projected = boundModelToolMessages(messages, undefined, "chat", NaN)
	expect(projected[0]).toMatchObject({
		tool_calls: [{ function: { arguments: '{"arguments_omitted":true,"history":"read_chat_messages"}' } }],
	})
	expect(messages[0].tool_calls[0].function.arguments).toBe("{}")
})
