import { describe, expect, it, vi } from "vitest"
import type OpenAI from "openai"
import { isRuntimeObservation } from "@clara/shared"
import { fallbackSystemMessages, rejectsSystemMessages } from "./system-message-fallback"
import { streamLoopProtectedChatCompletion } from "./loop-protected-chat"

type Message = OpenAI.Chat.ChatCompletionMessageParam
const messages: Message[] = [
	{ role: "system", content: "SOUL" },
	{ role: "user", content: "Pasta" },
	{ role: "system", name: "recalled_memory", content: "A saved recollection" },
	{
		role: "assistant",
		content: null,
		tool_calls: [{ id: "a", type: "function", function: { name: "inspect", arguments: "{}" } }],
	},
	{ role: "tool", tool_call_id: "a", content: "Result" },
	{ role: "system", name: "clara_control", content: "Time for your own thoughts" },
]
const rejection = Object.assign(new Error("System message must be at the beginning."), { status: 400 })
const chunk = { choices: [{ index: 0, delta: { content: "A thought" } }] }
async function drain(stream: AsyncGenerator) {
	const output = []
	for await (const value of stream) output.push(value)
	return output
}
function stream(chunks: unknown[]) {
	return {
		async *[Symbol.asyncIterator]() {
			await Promise.resolve()
			yield* chunks
		},
	}
}
function client(create: unknown) {
	return { chat: { completions: { create } } } as unknown as OpenAI
}

describe("system-message role fallback", () => {
	it("changes only later systems, preserves order and native tool pairs, and leaves the input untouched", () => {
		const original = structuredClone(messages)
		const result = fallbackSystemMessages(messages)!
		expect(result.map((m) => m.role)).toEqual(["system", "user", "user", "assistant", "tool", "user"])
		expect(result[0]).toBe(messages[0])
		expect(isRuntimeObservation(result[5])).toBe(true)
		expect(result.slice(3, 5)).toEqual(messages.slice(3, 5))
		expect(result[2]).toMatchObject({
			name: "recalled_memory",
			content: expect.stringContaining("not spoken by the user") as unknown,
		})
		expect(messages).toEqual(original)
		expect(fallbackSystemMessages(messages.slice(0, 2))).toBeNull()
	})
	it.each([
		"System messages are only supported at the start of the conversation",
		"Unexpected message role: system",
		"Conversation roles must alternate user/assistant/user/assistant/…",
		"No user query found in messages.",
	])("recognizes a template role rejection: %s", (message) => {
		expect(rejectsSystemMessages(Object.assign(new Error(message), { status: 400 }))).toBe(true)
	})
	it.each([
		Object.assign(new Error("Invalid tool arguments"), { status: 400 }),
		Object.assign(new Error("System message must be at the beginning."), { status: 429 }),
		new Error("Connection reset"),
		Object.assign(new Error("System message cannot contain images."), { status: 400 }),
	])("does not disguise unrelated errors", (error) => expect(rejectsSystemMessages(error)).toBe(false))
	it("retries once with late systems as explicitly labelled runtime user messages and captures the actual retry", async () => {
		const requests: unknown[] = []
		const create = vi
			.fn()
			.mockRejectedValueOnce(rejection)
			.mockResolvedValueOnce(stream([chunk]))
		const output = await drain(
			streamLoopProtectedChatCompletion(
				client(create),
				{ model: "default", messages, stream: true },
				{
					loopGuard: false,
					onRequest: (request) => {
						requests.push(structuredClone(request))
					},
				},
			),
		)
		expect(create).toHaveBeenCalledTimes(2)
		expect((requests[0] as { messages: Message[] }).messages).toEqual(messages)
		expect((requests[1] as { messages: Message[] }).messages).toEqual(fallbackSystemMessages(messages))
		expect(output).toEqual([chunk])
	})
	it("does not cache a rejection across requests or models behind an alias", async () => {
		const create = vi.fn().mockRejectedValueOnce(rejection).mockResolvedValue(stream([]))
		for (let n = 0; n < 2; n++)
			await drain(
				streamLoopProtectedChatCompletion(
					client(create),
					{ model: "default", messages, stream: true },
					{ loopGuard: false },
				),
			)
		expect(create).toHaveBeenCalledTimes(3)
		expect((create.mock.calls[2][0] as { messages: Message[] }).messages).toEqual(messages)
	})
	it("surfaces a failed fallback instead of repeatedly retrying", async () => {
		const create = vi.fn().mockRejectedValue(rejection)
		await expect(
			drain(
				streamLoopProtectedChatCompletion(
					client(create),
					{ model: "other", messages, stream: true },
					{ loopGuard: false },
				),
			),
		).rejects.toThrow(rejection)
		expect(create).toHaveBeenCalledTimes(2)
	})
	it("never replays a stream that has already emitted output", async () => {
		const create = vi.fn().mockResolvedValue({
			async *[Symbol.asyncIterator]() {
				await Promise.resolve()
				yield chunk
				throw rejection
			},
		})
		await expect(
			drain(
				streamLoopProtectedChatCompletion(
					client(create),
					{ model: "other", messages, stream: true },
					{ loopGuard: false },
				),
			),
		).rejects.toThrow(rejection)
		expect(create).toHaveBeenCalledTimes(1)
	})
	it("does not retry an unrelated error even with late systems present", async () => {
		const error = Object.assign(new Error("Invalid tool arguments"), { status: 400 })
		const create = vi.fn().mockRejectedValue(error)
		await expect(
			drain(
				streamLoopProtectedChatCompletion(
					client(create),
					{ model: "other", messages, stream: true },
					{ loopGuard: false },
				),
			),
		).rejects.toThrow(error)
		expect(create).toHaveBeenCalledTimes(1)
	})
})
