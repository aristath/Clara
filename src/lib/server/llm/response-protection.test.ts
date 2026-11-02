import { expect, it, vi } from "vitest"
import { streamLoopProtectedChatCompletion } from "./loop-protected-chat"
import { LLMOutputLoopError, LLMOutputLoopGuard } from "./repetition-guard"
it("retains the full periodic scan when a repeat period exceeds the fast tail", async () => {
	vi.useFakeTimers()
	try {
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
		const client = { chat: { completions: { create } } }
		const stream = streamLoopProtectedChatCompletion(
			client as never,
			{ model: "fixture", messages: [], stream: true },
			{ maxRetries: 0, loopGuard: { windowBytes: 128000, repeats: 3, checkIntervalMs: 5000 } },
		)
		expect((await stream.next()).done).toBe(false)
		const ending = expect(stream.next()).rejects.toBeInstanceOf(LLMOutputLoopError)
		await vi.advanceTimersByTimeAsync(5000)
		await ending
		expect(create).toHaveBeenCalledOnce()
	} finally {
		vi.useRealTimers()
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
			{ chat: { completions: { create } } } as never,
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

it("continues the same response and retries a deferred periodic scan", async () => {
	vi.useFakeTimers()
	const warning = vi.spyOn(console, "warn").mockImplementation(() => undefined)
	let release!: () => void
	const finished = new Promise<void>((resolve) => {
		release = resolve
	})
	const create = vi.fn(() =>
		Promise.resolve({
			async *[Symbol.asyncIterator]() {
				await Promise.resolve()
				yield { choices: [{ index: 0, delta: { content: "Progress" } }] }
				await finished
				yield { choices: [{ index: 0, delta: { content: " done" } }] }
			},
		}),
	)
	const stream = streamLoopProtectedChatCompletion(
		{ chat: { completions: { create } } } as never,
		{ model: "fixture", messages: [], stream: true },
		{ loopGuard: { checkIntervalMs: 5000 } },
	)
	try {
		expect(await stream.next()).toMatchObject({ value: { choices: [{ delta: { content: "Progress" } }] } })
		const scan = vi.spyOn(LLMOutputLoopGuard.prototype, "scan").mockImplementationOnce(() => {
			throw new Error("Interpreter temporarily unavailable")
		})
		await vi.advanceTimersByTimeAsync(5000)
		expect(warning).toHaveBeenCalledExactlyOnceWith("LLM repetition scan deferred:", expect.any(Error))
		await vi.advanceTimersByTimeAsync(5000)
		expect(scan).toHaveBeenCalledTimes(2)
		release()
		expect(await stream.next()).toMatchObject({ value: { choices: [{ delta: { content: " done" } }] } })
		expect((await stream.next()).done).toBe(true)
		expect(create).toHaveBeenCalledOnce()
	} finally {
		release()
		await stream.return(undefined)
		vi.restoreAllMocks()
		vi.useRealTimers()
	}
})
