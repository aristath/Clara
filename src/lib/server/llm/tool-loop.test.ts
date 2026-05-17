import { describe, expect, it, vi } from "vitest"
import type OpenAI from "openai"
import { streamWithTools } from "./tool-loop"
import { LLMOutputLoopError } from "./repetition-guard"

function chunkStream(chunks: unknown[]) {
	return {
		async *[Symbol.asyncIterator]() {
			for (const chunk of chunks) yield chunk
		},
	}
}

describe("streamWithTools", () => {
	it("stops runaway tool loops", async () => {
		let call = 0
		const client = {
			chat: {
				completions: {
					create: vi.fn(async () => {
						call++
						return chunkStream([
							{
								choices: [{
									delta: {
										tool_calls: [{
											index: 0,
											id: `call-${call}`,
											function: { name: "missing_tool", arguments: "{}" },
										}],
									},
								}],
							},
						])
					}),
				},
			},
		} as unknown as OpenAI

		await expect(async () => {
			for await (const _chunk of streamWithTools(client, "model", "Use tools forever", [], { maxToolRounds: 2 })) {
				// Drain the generator.
			}
		}).rejects.toThrow("LLM tool loop exceeded 2 rounds")
		expect(client.chat.completions.create).toHaveBeenCalledTimes(3)
	})

	it("allows final answers after tool use within the round limit", async () => {
		let call = 0
		const client = {
			chat: {
				completions: {
					create: vi.fn(async () => {
						call++
						if (call === 1) {
							return chunkStream([
								{
									choices: [{
										delta: {
											tool_calls: [{
												index: 0,
												id: "call-1",
												function: { name: "missing_tool", arguments: "{}" },
											}],
										},
									}],
								},
							])
						}
						return chunkStream([{ choices: [{ delta: { content: "Done." } }] }])
					}),
				},
			},
		} as unknown as OpenAI

		const chunks = []
		for await (const chunk of streamWithTools(client, "model", "Use one tool", [], { maxToolRounds: 2 })) {
			chunks.push(chunk)
		}

		expect(chunks.at(-1)).toEqual({ kind: "done", result: "Done." })
		expect(client.chat.completions.create).toHaveBeenCalledTimes(2)
	})

	it("heals exact repeated content loops by reissuing", async () => {
		let call = 0
		const client = {
			chat: {
				completions: {
					create: vi.fn(async () => {
						call++
						return call === 1
							? chunkStream([{ choices: [{ delta: { content: "abcabcabc" } }] }])
							: chunkStream([{ choices: [{ delta: { content: "Recovered." } }] }])
					}),
				},
			},
		} as unknown as OpenAI

		const chunks = []
		for await (const chunk of streamWithTools(client, "model", "loop", [], {
			loopGuard: { repeats: 3, checkIntervalMs: 0 },
		})) {
			chunks.push(chunk)
		}

		expect(chunks.at(-1)).toEqual({ kind: "done", result: "Recovered." })
		expect(client.chat.completions.create).toHaveBeenCalledTimes(2)
	})

	it("reports exact repeated reasoning loops even when reasoning is not emitted as task output", async () => {
		const client = {
			chat: {
				completions: {
					create: vi.fn(async () => chunkStream([
						{ choices: [{ delta: { reasoning_content: "think-think-think-" } }] },
					])),
				},
			},
		} as unknown as OpenAI

		await expect(async () => {
			for await (const _chunk of streamWithTools(client, "model", "loop", [], {
				loopGuard: { repeats: 3, checkIntervalMs: 0 },
				loopProtection: { maxRetries: 1 },
			})) {
				// Drain the generator.
			}
		}).rejects.toBeInstanceOf(LLMOutputLoopError)
		expect(client.chat.completions.create).toHaveBeenCalledTimes(2)
	})
})
