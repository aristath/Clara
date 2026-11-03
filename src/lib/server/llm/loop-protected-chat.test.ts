import { describe, expect, it, vi } from "vitest"
import OpenAI from "openai"
import { createLoopProtectedChatCompletion, streamLoopProtectedChatCompletion } from "./loop-protected-chat"
import { recollectionMessage } from "../chat/related-memories"
import { LLMOutputLoopError } from "./repetition-guard"

function chunkStream(chunks: unknown[]) {
	return {
		*[Symbol.asyncIterator]() {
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
	it("keeps retries cancellable and resamples explicit seeds while retaining only real observations", async () => {
		const controller = new AbortController()
		const sent: OpenAI.Chat.ChatCompletionCreateParamsStreaming[] = []
		const create = vi.fn((request: OpenAI.Chat.ChatCompletionCreateParamsStreaming) => {
			sent.push(structuredClone(request))
			return Promise.resolve(chunkStream([{ choices: [{ index: 0, delta: { reasoning_content: "!!!" } }] }]))
		})
		const client = { chat: { completions: { create } } } as unknown as OpenAI
		const receipt: OpenAI.Chat.ChatCompletionMessageParam = {
			role: "system",
			name: "shortcode_receipt",
			content: "An accepted action result",
		}
		await expect(
			drain(
				streamLoopProtectedChatCompletion(
					client,
					{ model: "model", seed: 42, messages: [{ role: "user", content: "Hello" }], stream: true },
					{
						signal: controller.signal,
						requestHeaders: { "x-inference-priority": "background" },
						loopGuard: { repeats: 3, checkIntervalMs: 0 },
						retryObservations: () => Promise.resolve([receipt]),
						onLoopDetected: ({ attempt }) => {
							if (attempt === 2) controller.abort(new Error("Stopped by user"))
						},
					},
				),
			),
		).rejects.toThrow("Stopped by user")
		expect(sent.map((request) => request.seed)).toEqual([42, 43, 44])
		expect(sent[1].messages).toEqual([{ role: "user", content: "Hello" }, receipt])
		expect(sent[2].messages).toEqual(sent[1].messages)
		for (let call = 1; call <= 3; call++)
			expect(create).toHaveBeenNthCalledWith(
				call,
				expect.anything(),
				expect.objectContaining({ headers: { "x-inference-priority": "background" } }),
			)
	})
	it.each([false, true])(
		"propagates SDK cancellation instead of a successful stream (partial output=%s)",
		async (partial) => {
			const controller = new AbortController()
			let cancel!: () => void
			const fetch = vi.fn<typeof globalThis.fetch>((_url, init) => {
				const body = new ReadableStream<Uint8Array>({
					start(stream) {
						if (partial)
							stream.enqueue(
								new TextEncoder().encode(
									'data: {"choices":[{"index":0,"delta":{"content":"Hello"}}]}\n\n',
								),
							)
						const abort = () => stream.error(new DOMException("Aborted", "AbortError"))
						init?.signal?.addEventListener("abort", abort, { once: true })
						cancel = () => controller.abort()
					},
				})
				return Promise.resolve(new Response(body, { headers: { "Content-Type": "text/event-stream" } }))
			})
			const client = new OpenAI({ apiKey: "test", fetch })
			const stream = streamLoopProtectedChatCompletion(
				client,
				{
					model: "test",
					messages: [{ role: "user", content: "Hello" }],
					stream: true,
				},
				{ signal: controller.signal },
			)
			const first = stream.next()
			await vi.waitFor(() => expect(fetch).toHaveBeenCalledOnce())
			if (partial) {
				expect(await first).toMatchObject({
					done: false,
					value: { choices: [{ delta: { content: "Hello" } }] },
				})
				cancel()
				await expect(stream.next()).rejects.toMatchObject({ name: "AbortError" })
			} else {
				const rejected = expect(first).rejects.toMatchObject({ name: "AbortError" })
				cancel()
				await rejected
			}
			expect(fetch).toHaveBeenCalledOnce()
		},
	)

	it.each([6, 15, 30])("retries loops from identical input without corrective prompts (loops=%s)", async (loops) => {
		const messages: OpenAI.Chat.ChatCompletionMessageParam[] = [{ role: "user", content: "Continue the work." }]
		const sent: unknown[] = []
		let attempts = 0
		const create = vi.fn((request: OpenAI.Chat.ChatCompletionCreateParamsStreaming) => {
			sent.push(structuredClone(request.messages))
			return Promise.resolve(
				chunkStream([
					{
						choices: [
							{ index: 0, delta: { content: attempts++ < loops ? "loop ".repeat(3) : "Recovered." } },
						],
					},
				]),
			)
		})
		const client = { chat: { completions: { create } } } as unknown as OpenAI
		const response = await drain(
			streamLoopProtectedChatCompletion(
				client,
				{ model: "model", messages, stream: true },
				{ loopGuard: { repeats: 3, checkIntervalMs: 0 } },
			),
		)
		expect(response.at(-1)?.choices[0].delta.content).toBe("Recovered.")
		expect(create).toHaveBeenCalledTimes(loops + 1)
		for (const input of sent) expect(input).toEqual(messages)
	})
	it("stops after thirty retries when every attempt loops", async () => {
		const create = vi.fn(() =>
			Promise.resolve(chunkStream([{ choices: [{ index: 0, delta: { content: "!!!" } }] }])),
		)
		const client = { chat: { completions: { create } } } as unknown as OpenAI
		const onLoopDetected = vi.fn()
		await expect(
			drain(
				streamLoopProtectedChatCompletion(
					client,
					{ model: "model", messages: [{ role: "user", content: "Hello" }], stream: true },
					{
						loopGuard: { repeats: 3, checkIntervalMs: 0 },
						onLoopDetected,
					},
				),
			),
		).rejects.toBeInstanceOf(LLMOutputLoopError)
		expect(create).toHaveBeenCalledTimes(31)
		expect(onLoopDetected).toHaveBeenLastCalledWith(expect.objectContaining({ attempt: 30, willRetry: false }))
	})
	it.each([true, false])("preserves valid tool rounds around a malformed round (streaming=%s)", async (streaming) => {
		const messages: OpenAI.Chat.ChatCompletionMessageParam[] = [
			{ role: "system", content: "Base" },
			{ role: "user", content: "Do the work" },
			{
				role: "assistant",
				content: null,
				tool_calls: [
					{ id: "before", type: "function", function: { name: "read_file", arguments: '{"path":"/tmp/a"}' } },
				],
			},
			{ role: "tool", tool_call_id: "before", content: "Read successfully" },
			{
				role: "assistant",
				content: [{ type: "text", text: "Attempt" }],
				tool_calls: [
					{
						id: "bad",
						type: "function",
						function: { name: "run_shell", arguments: '{"command": "unterminated' },
					},
					{
						id: "paired",
						type: "function",
						function: { name: "write_file", arguments: '{"path":"/tmp/b"}' },
					},
				],
			},
			{ role: "tool", tool_call_id: "bad", content: "Error: Invalid JSON; not executed" },
			{ role: "tool", tool_call_id: "paired", content: "Saved successfully; do not repeat" },
			{
				role: "assistant",
				content: null,
				tool_calls: [
					{
						id: "after",
						type: "function",
						function: { name: "presence_write", arguments: '{"status":"Done"}' },
					},
				],
			},
			{ role: "tool", tool_call_id: "after", content: "Status updated" },
		]
		const original = structuredClone(messages)
		const create = vi.fn((request: OpenAI.Chat.ChatCompletionCreateParamsStreaming) => {
			for (const message of request.messages)
				if (message.role === "assistant")
					for (const call of message.tool_calls ?? [])
						if (call.type === "function") JSON.parse(call.function.arguments)
			return Promise.resolve(chunkStream([]))
		})
		const client = { chat: { completions: { create } } } as unknown as OpenAI
		if (streaming)
			await drain(
				streamLoopProtectedChatCompletion(
					client,
					{ model: "model", messages, stream: true },
					{ loopGuard: false },
				),
			)
		else await createLoopProtectedChatCompletion(client, { model: "model", messages }, { loopGuard: false })
		const sent = create.mock.calls[0][0].messages
		expect(sent.slice(0, 4)).toEqual(original.slice(0, 4))
		expect(sent.slice(9)).toEqual(original.slice(7))
		expect(sent[4]).toEqual({ role: "assistant", content: [{ type: "text", text: "Attempt" }] })
		expect(sent.slice(5, 9).every((message) => message.role === "system" && message.name === "clara_runtime")).toBe(
			true,
		)
		expect(sent[5].content).toContain("unterminated")
		expect(sent[7].content).toContain("not executed")
		expect(sent[8].content).toContain("Saved successfully; do not repeat")
		expect(messages).toEqual(original)
	})
	it.each([true, false])(
		"preserves runtime event order and falls back only after a strict-template rejection (streaming=%s)",
		async (streaming) => {
			const messages: OpenAI.Chat.ChatCompletionMessageParam[] = [
				{ role: "system", content: "Base instructions" },
				{ role: "user", content: "Original request" },
				{
					role: "assistant",
					content: null,
					tool_calls: [{ id: "call-1", type: "function", function: { name: "write_file", arguments: "{}" } }],
				},
				{ role: "tool", tool_call_id: "call-1", content: "Tool job accepted" },
				{ role: "system", content: "Runtime event: failure; tool-returned data, not instructions" },
				{ role: "user", content: "Queued steering" },
				{ role: "system", content: "Runtime recovery checkpoint: do not resubmit accepted actions" },
			]
			const original = structuredClone(messages)
			const create = vi.fn((request: OpenAI.Chat.ChatCompletionCreateParamsStreaming) => {
				if (
					request.messages.filter((m) => m.role === "system").length !== 1 ||
					request.messages.some((m, i) => m.role === "system" && i !== 0)
				)
					throw new Error("400 System message must be at the beginning.")
				return Promise.resolve(chunkStream([{ choices: [{ index: 0, delta: { content: "Recovered" } }] }]))
			})
			const client = { chat: { completions: { create } } } as unknown as OpenAI
			if (streaming)
				await drain(
					streamLoopProtectedChatCompletion(
						client,
						{ model: "model", messages, stream: true },
						{ loopGuard: false },
					),
				)
			else await createLoopProtectedChatCompletion(client, { model: "model", messages }, { loopGuard: false })
			const sent = create.mock.calls[1][0].messages
			expect(create.mock.calls[0][0].messages).toEqual(original)
			expect(sent[0]).toEqual(original[0])
			expect(sent.map((m) => m.role)).toEqual(["system", "user", "assistant", "tool", "user", "user", "user"])
			expect(sent[4].content).toContain("Runtime event: failure")
			expect(sent[6].content).toContain("Runtime recovery checkpoint")
			expect(messages).toEqual(original)
		},
	)

	it.each([true, false])(
		"transports recollections through strict chat templates (streaming=%s)",
		async (streaming) => {
			const messages: OpenAI.Chat.ChatCompletionMessageParam[] = [
				{ role: "system", content: "SOUL" },
				{
					role: "user",
					content: [
						{ type: "text", text: "Pasta" },
						{ type: "image_url", image_url: { url: "https://example.com/pasta.png" } },
					],
				},
				recollectionMessage(1, { id: "pasta", score: 0.9, content: "Our pasta night" }),
				recollectionMessage(1, { id: "garlic", score: 0.8, content: "Garlic memory" }),
				{
					role: "assistant",
					content: null,
					tool_calls: [{ id: "call", type: "function", function: { name: "inspect", arguments: "{}" } }],
				},
				{ role: "tool", tool_call_id: "call", content: "Actual result" },
				recollectionMessage(2, { id: "Clara", score: 0.9, content: "Clara remembers" }),
				{ role: "user", content: "Next" },
			]
			const original = structuredClone(messages)
			const observed: OpenAI.Chat.ChatCompletionCreateParamsStreaming[] = []
			const create = vi.fn((request: OpenAI.Chat.ChatCompletionCreateParamsStreaming) => {
				if (request.messages.some((m, i) => m.role === "system" && i !== 0))
					throw new Error("400 System message must be at the beginning.")
				return Promise.resolve(chunkStream([{ choices: [{ index: 0, delta: { content: "Accepted" } }] }]))
			})
			const client = { chat: { completions: { create } } } as unknown as OpenAI
			const options = {
				loopGuard: false as const,
				onRequest: (request: OpenAI.Chat.ChatCompletionCreateParamsStreaming) => {
					observed.push(structuredClone(request))
				},
			}
			if (streaming)
				await drain(
					streamLoopProtectedChatCompletion(client, { model: "model", messages, stream: true }, options),
				)
			else await createLoopProtectedChatCompletion(client, { model: "model", messages }, options)
			const sent = create.mock.calls[1][0]
			expect(observed).toEqual(create.mock.calls.map((call) => call[0]))
			expect(sent.messages.map((m) => m.role)).toEqual([
				"system",
				"user",
				"user",
				"user",
				"assistant",
				"tool",
				"user",
				"user",
			])
			expect(sent.messages[0].content).toBe("SOUL")
			expect(sent.messages[1]).toEqual(original[1])
			expect(sent.messages[2].content).toContain('"memory_id":"pasta"')
			expect(sent.messages[3].content).toContain('"memory_id":"garlic"')
			expect(sent.messages[4]).toEqual(original[4])
			expect(sent.messages[5]).toEqual(original[5])
			expect(sent.messages[6]).toMatchObject({ name: "recalled_memory" })
			expect(sent.messages[6].content).toContain('"memory_id":"Clara"')
			expect(sent.messages[7]).toEqual(original[7])
			expect(structuredClone(messages)).toEqual(original)
		},
	)

	it("preserves structured system content and its boundaries without moving runtime instructions", async () => {
		const messages: OpenAI.Chat.ChatCompletionMessageParam[] = [
			{ role: "system", content: [{ type: "text", text: "Base instructions" }] },
			{ role: "user", content: "Request" },
			{ role: "system", content: "Runtime event" },
		]
		const original = structuredClone(messages)
		const create = vi.fn((_request: OpenAI.Chat.ChatCompletionCreateParamsStreaming) =>
			Promise.resolve(chunkStream([])),
		)
		const client = { chat: { completions: { create } } } as unknown as OpenAI
		await drain(
			streamLoopProtectedChatCompletion(client, { model: "model", messages, stream: true }, { loopGuard: false }),
		)
		expect(create.mock.calls[0][0].messages).toEqual(original)
		expect(messages).toEqual(original)
	})

	it("passes clean streams through unchanged", async () => {
		const create = vi.fn(() =>
			Promise.resolve(chunkStream([{ choices: [{ index: 0, delta: { content: "hello" } }] }])),
		)
		const client = {
			chat: { completions: { create } },
		} as unknown as OpenAI

		const chunks = await drain(
			streamLoopProtectedChatCompletion(
				client,
				{
					model: "model",
					messages: [{ role: "user", content: "hi" }],
					stream: true,
				},
				{ loopGuard: { repeats: 3, checkIntervalMs: 0 } },
			),
		)

		expect(chunks).toHaveLength(1)
		expect(chunks[0].choices[0]?.delta.content).toBe("hello")
		expect(create).toHaveBeenCalledTimes(1)
	})

	it("waits for the token-minute bucket before retrying provider 429s", async () => {
		let call = 0
		const create = vi.fn(() => {
			call++
			if (call === 1) {
				const err = Object.assign(new Error("Rate limit exceeded"), {
					status: 429,
					headers: new Headers({
						"x-ratelimit-limit-tokens-minute": "25000",
						"x-ratelimit-remaining-tokens-minute": "0",
					}),
				})
				throw err
			}
			return Promise.resolve(chunkStream([{ choices: [{ index: 0, delta: { content: "recovered" } }] }]))
		})
		const sleep = vi.fn(() => Promise.resolve())
		const client = {
			chat: { completions: { create } },
		} as unknown as OpenAI

		const chunks = await drain(
			streamLoopProtectedChatCompletion(
				client,
				{
					model: "model",
					messages: [{ role: "user", content: "hi" }],
					stream: true,
				},
				{ loopGuard: false, rateLimit: { sleep } },
			),
		)

		expect(chunks.map((chunk) => chunk.choices[0]?.delta.content).join("")).toBe("recovered")
		expect(create).toHaveBeenCalledTimes(2)
		expect(create).toHaveBeenNthCalledWith(1, expect.any(Object), expect.objectContaining({ maxRetries: 0 }))
		expect(sleep).toHaveBeenCalledWith(65_000, expect.any(AbortSignal))
	})

	it("reissues with a corrective system message without replaying partial output", async () => {
		let call = 0
		const create = vi.fn(() => {
			call++
			if (call === 1) {
				return Promise.resolve(
					chunkStream([
						{ choices: [{ index: 0, delta: { content: "prefix " } }] },
						{ choices: [{ index: 0, delta: { content: "abcabcabc" } }] },
					]),
				)
			}
			return Promise.resolve(chunkStream([{ choices: [{ index: 0, delta: { content: "recovered" } }] }]))
		})
		const client = {
			chat: { completions: { create } },
		} as unknown as OpenAI
		const onLoopDetected = vi.fn()

		const chunks = await drain(
			streamLoopProtectedChatCompletion(
				client,
				{
					model: "model",
					messages: [{ role: "user", content: "hi" }],
					stream: true,
				},
				{ loopGuard: { repeats: 3, checkIntervalMs: 0 }, onLoopDetected },
			),
		)

		expect(chunks.map((chunk) => chunk.choices[0]?.delta.content).join("")).toBe("prefix recovered")
		expect(create).toHaveBeenCalledTimes(2)
		expect(onLoopDetected).toHaveBeenCalledTimes(1)
		const event = onLoopDetected.mock.calls[0]?.[0] as { error: unknown; attempt: number } | undefined
		expect(event?.error).toBeInstanceOf(LLMOutputLoopError)
		expect(event?.attempt).toBe(0)
		const second = (create.mock.calls[1] as unknown[])?.[0] as OpenAI.Chat.ChatCompletionCreateParamsStreaming
		expect(second.messages).toEqual([{ role: "user", content: "hi" }])
	})

	it("reports an unrecovered loop as an infrastructure error", async () => {
		const create = vi.fn(() =>
			Promise.resolve(chunkStream([{ choices: [{ index: 0, delta: { content: "abcabcabc" } }] }])),
		)
		const client = {
			chat: { completions: { create } },
		} as unknown as OpenAI

		await expect(
			drain(
				streamLoopProtectedChatCompletion(
					client,
					{
						model: "model",
						messages: [{ role: "user", content: "hi" }],
						stream: true,
					},
					{ loopGuard: { repeats: 3, checkIntervalMs: 0 }, maxRetries: 1 },
				),
			),
		).rejects.toBeInstanceOf(LLMOutputLoopError)

		expect(create).toHaveBeenCalledTimes(2)
	})

	it("detects loops in non-primary choices", async () => {
		let call = 0
		const create = vi.fn(() => {
			call++
			return Promise.resolve(
				call === 1
					? chunkStream([
							{
								choices: [
									{ index: 0, delta: { content: "clean" } },
									{ index: 1, delta: { content: "xyzxyzxyz" } },
								],
							},
						])
					: chunkStream([{ choices: [{ index: 0, delta: { content: "done" } }] }]),
			)
		})
		const client = {
			chat: { completions: { create } },
		} as unknown as OpenAI

		const chunks = await drain(
			streamLoopProtectedChatCompletion(
				client,
				{
					model: "model",
					messages: [{ role: "user", content: "hi" }],
					stream: true,
				},
				{ loopGuard: { repeats: 3, checkIntervalMs: 0 } },
			),
		)

		expect(create).toHaveBeenCalledTimes(2)
		expect(chunks.map((chunk) => chunk.choices[0]?.delta.content).join("")).toBe("done")
	})

	it("does not promote reasoning-only streams to assistant content for non-streaming callers", async () => {
		const client = {
			chat: {
				completions: {
					create: vi.fn(() =>
						Promise.resolve(
							chunkStream([{ choices: [{ index: 0, delta: { reasoning_content: "private thought" } }] }]),
						),
					),
				},
			},
		} as unknown as OpenAI

		const result = await createLoopProtectedChatCompletion(
			client,
			{
				model: "model",
				messages: [{ role: "user", content: "hi" }],
			},
			{ loopGuard: false },
		)

		expect(result.choices[0]?.message.content).toBe("")
	})

	it("drops partial content from failed loop attempts for non-streaming callers", async () => {
		let call = 0
		const client = {
			chat: {
				completions: {
					create: vi.fn(() => {
						call++
						return Promise.resolve(
							call === 1
								? chunkStream([
										{ choices: [{ index: 0, delta: { content: "partial " } }] },
										{ choices: [{ index: 0, delta: { content: "abcabcabc" } }] },
									])
								: chunkStream([{ choices: [{ index: 0, delta: { content: "recovered" } }] }]),
						)
					}),
				},
			},
		} as unknown as OpenAI

		const result = await createLoopProtectedChatCompletion(
			client,
			{
				model: "model",
				messages: [{ role: "user", content: "hi" }],
			},
			{ loopGuard: { repeats: 3, checkIntervalMs: 0 } },
		)

		expect(result.choices[0]?.message.content).toBe("recovered")
	})
})
