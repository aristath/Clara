import { modelTestClient } from "./http-test-support"
import { describe, expect, it, vi } from "vitest"
import type OpenAI from "openai"
import { isRuntimeObservation } from "../../../../apps/clara-ui/src/browser/index.js"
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

describe("system-message role fallback", () => {
	it.each([
		"System messages are only supported at the start of the conversation",
		"Unexpected message role: system",
		"Conversation roles must alternate user/assistant/user/assistant/…",
		"No user query found in messages.",
	])("recognizes a template role rejection: %s", async (message) => {
		const create = vi
			.fn()
			.mockRejectedValueOnce(Object.assign(new Error(message), { status: 400 }))
			.mockResolvedValueOnce(stream([chunk]))
		expect(
			await drain(
				streamLoopProtectedChatCompletion(await modelTestClient(create), {
					model: "fixture",
					messages,
					stream: true,
				}),
			),
		).toEqual([chunk])
		expect(create).toHaveBeenCalledTimes(2)
	})
	it.each([
		Object.assign(new Error("Invalid tool arguments"), { status: 400 }),
		Object.assign(new Error("System message must be at the beginning."), { status: 429 }),
		new Error("Connection reset"),
		Object.assign(new Error("System message cannot contain images."), { status: 400 }),
	])("does not disguise unrelated errors", async (error) => {
		const create = vi.fn().mockRejectedValue(error)
		await expect(
			drain(
				streamLoopProtectedChatCompletion(
					await modelTestClient(create),
					{ model: "fixture", messages, stream: true },
					{ rateLimit: { maxRetries: 0 } },
				),
			),
		).rejects.toThrow(error.message)
		expect(create).toHaveBeenCalledOnce()
	})
	it("retries once with late systems as explicitly labelled runtime user messages and captures the actual retry", async () => {
		const requests: unknown[] = []
		const create = vi
			.fn()
			.mockRejectedValueOnce(rejection)
			.mockResolvedValueOnce(stream([chunk]))
		const output = await drain(
			streamLoopProtectedChatCompletion(
				await modelTestClient(create),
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
		const fallback = (requests[1] as { messages: Message[] }).messages
		expect(fallback.map((m) => m.role)).toEqual(["system", "user", "user", "assistant", "tool", "user"])
		expect(isRuntimeObservation(fallback[5])).toBe(true)
		expect(fallback.slice(3, 5)).toEqual(messages.slice(3, 5))
		expect(fallback[2]).toMatchObject({
			name: "recalled_memory",
			content: expect.stringContaining("not spoken by the user") as unknown,
		})
		expect(messages[2].role).toBe("system")
		expect(output).toEqual([chunk])
	})
	it("does not cache a rejection across requests or models behind an alias", async () => {
		const create = vi.fn().mockRejectedValueOnce(rejection).mockResolvedValue(stream([]))
		for (let n = 0; n < 2; n++)
			await drain(
				streamLoopProtectedChatCompletion(
					await modelTestClient(create),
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
					await modelTestClient(create),
					{ model: "other", messages, stream: true },
					{ loopGuard: false },
				),
			),
		).rejects.toThrow(rejection.message)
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
					await modelTestClient(create),
					{ model: "other", messages, stream: true },
					{ loopGuard: false },
				),
			),
		).rejects.toThrow(rejection.message)
		expect(create).toHaveBeenCalledTimes(1)
	})
	it("does not retry an unrelated error even with late systems present", async () => {
		const error = Object.assign(new Error("Invalid tool arguments"), { status: 400 })
		const create = vi.fn().mockRejectedValue(error)
		await expect(
			drain(
				streamLoopProtectedChatCompletion(
					await modelTestClient(create),
					{ model: "other", messages, stream: true },
					{ loopGuard: false },
				),
			),
		).rejects.toThrow(error.message)
		expect(create).toHaveBeenCalledTimes(1)
	})
})
