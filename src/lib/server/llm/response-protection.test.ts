import { modelTestClient } from "./http-test-support"
import { expect, it, vi } from "vitest"
import { streamLoopProtectedChatCompletion } from "./loop-protected-chat"
import { LLMOutputLoopError } from "./repetition-guard"
it("retains the full periodic scan when a repeat period exceeds the fast tail", async () => {
	{
		const unit = Array.from({ length: 4000 }, (_, i) => String.fromCodePoint(0x1000 + i)).join("")
		const create = vi.fn((_request: unknown, options: { signal: AbortSignal }) =>
			Promise.resolve({
				async *[Symbol.asyncIterator]() {
					yield { choices: [{ index: 0, delta: { content: unit.repeat(3) } }] }
					await new Promise((_, reject) =>
						options.signal.addEventListener(
							"abort",
							() =>
								reject(
									options.signal.reason instanceof Error
										? options.signal.reason
										: new Error("Aborted"),
								),
							{ once: true },
						),
					)
				},
			}),
		)
		const client = await modelTestClient(create)
		const stream = streamLoopProtectedChatCompletion(
			client,
			{ model: "fixture", messages: [], stream: true },
			{ maxRetries: 0, loopGuard: { windowBytes: 128000, repeats: 3, checkIntervalMs: 20 } },
		)
		expect((await stream.next()).done).toBe(false)
		const ending = expect(stream.next()).rejects.toBeInstanceOf(LLMOutputLoopError)
		await ending
		expect(create).toHaveBeenCalledOnce()
	}
})
it("keeps log-only detection from aborting output or starting another request", async () => {
	const warning = vi.spyOn(console, "warn").mockImplementation(() => undefined)
	try {
		const create = vi.fn(() =>
			Promise.resolve({
				async *[Symbol.asyncIterator]() {
					await Promise.resolve()
					yield { choices: [{ index: 0, delta: { content: "ababab" } }] }
					yield { choices: [{ index: 0, delta: { content: " done" } }] }
				},
			}),
		)
		const stream = streamLoopProtectedChatCompletion(
			await modelTestClient(create),
			{ model: "fixture", messages: [], stream: true },
			{ action: "log", loopGuard: { repeats: 3, checkIntervalMs: 0 } },
		)
		const chunks = []
		for await (const chunk of stream) chunks.push(chunk)
		expect(chunks).toHaveLength(2)
		expect(create).toHaveBeenCalledOnce()
		expect(warning).toHaveBeenCalledOnce()
	} finally {
		warning.mockRestore()
	}
})
