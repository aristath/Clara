import { describe, expect, it, vi } from "vitest"
import type OpenAI from "openai"
import { createLoopProtectedChatCompletion, streamLoopProtectedChatCompletion } from "./loop-protected-chat"
import { LLMOutputLoopError } from "./repetition-guard"

function chunkStream(chunks: unknown[]) {
	return {
		async *[Symbol.asyncIterator]() {
			for (const chunk of chunks) yield chunk
		},
	}
}

async function drain(stream: AsyncGenerator<OpenAI.Chat.ChatCompletionChunk>) {
	const chunks = []
	for await (const chunk of stream) chunks.push(chunk)
	return chunks
}

describe("streamLoopProtectedChatCompletion", () => {
	it("passes clean streams through unchanged", async () => {
		const client = {
			chat: {
				completions: {
					create: vi.fn(async () => chunkStream([
						{ choices: [{ index: 0, delta: { content: "hello" } }] },
					])),
				},
			},
		} as unknown as OpenAI

		const chunks = await drain(streamLoopProtectedChatCompletion(client, {
			model: "model",
			messages: [{ role: "user", content: "hi" }],
			stream: true,
		}, { loopGuard: { repeats: 3, checkIntervalMs: 0 } }))

		expect(chunks).toHaveLength(1)
		expect(chunks[0].choices[0]?.delta.content).toBe("hello")
		expect(client.chat.completions.create).toHaveBeenCalledTimes(1)
	})

	it("reissues with a corrective user message and truncated partial assistant output", async () => {
		let call = 0
		const client = {
			chat: {
				completions: {
					create: vi.fn(async () => {
						call++
						if (call === 1) {
							return chunkStream([
								{ choices: [{ index: 0, delta: { content: "prefix " } }] },
								{ choices: [{ index: 0, delta: { content: "abcabcabc" } }] },
							])
						}
						return chunkStream([{ choices: [{ index: 0, delta: { content: "recovered" } }] }])
					}),
				},
			},
		} as unknown as OpenAI
		const onLoopDetected = vi.fn()

		const chunks = await drain(streamLoopProtectedChatCompletion(client, {
			model: "model",
			messages: [{ role: "user", content: "hi" }],
			stream: true,
		}, { loopGuard: { repeats: 3, checkIntervalMs: 0 }, onLoopDetected }))

		expect(chunks.map((chunk) => chunk.choices[0]?.delta.content).join("")).toBe("prefix recovered")
		expect(client.chat.completions.create).toHaveBeenCalledTimes(2)
		expect(onLoopDetected).toHaveBeenCalledTimes(1)
		expect(onLoopDetected.mock.calls[0]?.[0]).toBeInstanceOf(LLMOutputLoopError)
		expect(onLoopDetected.mock.calls[0]?.[1]).toBe(0)
		const second = vi.mocked(client.chat.completions.create).mock.calls[1]?.[0] as OpenAI.Chat.ChatCompletionCreateParamsStreaming
		expect(second.messages).toHaveLength(3)
		expect(second.messages[1]).toMatchObject({ role: "assistant", content: "prefix " })
		expect(second.messages[2]).toMatchObject({
			role: "user",
			content: expect.stringContaining("INTERRUPT"),
		})
	})

	it("reports an unrecovered loop as an infrastructure error", async () => {
		const client = {
			chat: {
				completions: {
					create: vi.fn(async () => chunkStream([
						{ choices: [{ index: 0, delta: { content: "abcabcabc" } }] },
					])),
				},
			},
		} as unknown as OpenAI

		await expect(drain(streamLoopProtectedChatCompletion(client, {
			model: "model",
			messages: [{ role: "user", content: "hi" }],
			stream: true,
		}, { loopGuard: { repeats: 3, checkIntervalMs: 0 }, maxRetries: 1 }))).rejects.toBeInstanceOf(LLMOutputLoopError)

		expect(client.chat.completions.create).toHaveBeenCalledTimes(2)
	})

	it("detects loops in non-primary choices", async () => {
		let call = 0
		const client = {
			chat: {
				completions: {
					create: vi.fn(async () => {
						call++
						return call === 1
							? chunkStream([{ choices: [
								{ index: 0, delta: { content: "clean" } },
								{ index: 1, delta: { content: "xyzxyzxyz" } },
							] }])
							: chunkStream([{ choices: [{ index: 0, delta: { content: "done" } }] }])
					}),
				},
			},
		} as unknown as OpenAI

		const chunks = await drain(streamLoopProtectedChatCompletion(client, {
			model: "model",
			messages: [{ role: "user", content: "hi" }],
			stream: true,
		}, { loopGuard: { repeats: 3, checkIntervalMs: 0 } }))

		expect(client.chat.completions.create).toHaveBeenCalledTimes(2)
		expect(chunks.map((chunk) => chunk.choices[0]?.delta.content).join("")).toBe("done")
	})

	it("does not promote reasoning-only streams to assistant content for non-streaming callers", async () => {
		const client = {
			chat: {
				completions: {
					create: vi.fn(async () => chunkStream([
						{ choices: [{ index: 0, delta: { reasoning_content: "private thought" } }] },
					])),
				},
			},
		} as unknown as OpenAI

		const result = await createLoopProtectedChatCompletion(client, {
			model: "model",
			messages: [{ role: "user", content: "hi" }],
		}, { loopGuard: false })

		expect(result.choices[0]?.message.content).toBe("")
	})

	it("drops partial content from failed loop attempts for non-streaming callers", async () => {
		let call = 0
		const client = {
			chat: {
				completions: {
					create: vi.fn(async () => {
						call++
						return call === 1
							? chunkStream([
								{ choices: [{ index: 0, delta: { content: "partial " } }] },
								{ choices: [{ index: 0, delta: { content: "abcabcabc" } }] },
							])
							: chunkStream([{ choices: [{ index: 0, delta: { content: "recovered" } }] }])
					}),
				},
			},
		} as unknown as OpenAI

		const result = await createLoopProtectedChatCompletion(client, {
			model: "model",
			messages: [{ role: "user", content: "hi" }],
		}, { loopGuard: { repeats: 3, checkIntervalMs: 0 } })

		expect(result.choices[0]?.message.content).toBe("recovered")
	})
})
