import { describe, expect, it, vi } from "vitest"
import { homedir } from "node:os"
import type OpenAI from "openai"
import { streamWithTools } from "./tool-loop"
import { LLMOutputLoopError } from "./repetition-guard"

function chunkStream(chunks: unknown[]) {
	return {
		*[Symbol.asyncIterator]() {
			for (const chunk of chunks) yield chunk
		},
	}
}

describe("streamWithTools", () => {
	it("adds task working-directory guidance only for task runs", async () => {
		const create = vi.fn(() => Promise.resolve(chunkStream([{ choices: [{ delta: { content: "Done." } }] }])))
		const client = {
			chat: { completions: { create } },
		} as unknown as OpenAI

		for await (const _chunk of streamWithTools(client, "model", "prompt", [], { taskId: "demo-task" })) {
			// Drain the generator.
		}

		const request = (create.mock.calls[0] as unknown[])?.[0] as OpenAI.Chat.ChatCompletionCreateParamsStreaming
		const system = request.messages[0]?.content
		expect(system).toContain("TASK_CWD")
		expect(system).toContain("Task_CWD()")
		expect(system).toContain(`${homedir()}/.clara/tasks/artifacts/demo-task`)
	})

	it("does not advertise task working-directory paths outside task runs", async () => {
		const create = vi.fn(() => Promise.resolve(chunkStream([{ choices: [{ delta: { content: "Done." } }] }])))
		const client = {
			chat: { completions: { create } },
		} as unknown as OpenAI

		for await (const _chunk of streamWithTools(client, "model", "prompt", [])) {
			// Drain the generator.
		}

		const request = (create.mock.calls[0] as unknown[])?.[0] as OpenAI.Chat.ChatCompletionCreateParamsStreaming
		const system = request.messages[0]?.content
		expect(system).not.toContain("Task_CWD()")
	})

	it("stops runaway tool loops", async () => {
		let call = 0
		const create = vi.fn(() => {
			call++
			return Promise.resolve(
				chunkStream([
					{
						choices: [
							{
								delta: {
									tool_calls: [
										{
											index: 0,
											id: `call-${call}`,
											function: { name: "missing_tool", arguments: "{}" },
										},
									],
								},
							},
						],
					},
				]),
			)
		})
		const client = {
			chat: { completions: { create } },
		} as unknown as OpenAI

		await expect(async () => {
			for await (const _chunk of streamWithTools(client, "model", "Use tools forever", [], {
				maxToolRounds: 2,
			})) {
				// Drain the generator.
			}
		}).rejects.toThrow("LLM tool loop exceeded 2 rounds")
		expect(create).toHaveBeenCalledTimes(3)
	})

	it("allows final answers after tool use within the round limit", async () => {
		let call = 0
		const create = vi.fn(() => {
			call++
			if (call === 1) {
				return Promise.resolve(
					chunkStream([
						{
							choices: [
								{
									delta: {
										tool_calls: [
											{
												index: 0,
												id: "call-1",
												function: { name: "missing_tool", arguments: "{}" },
											},
										],
									},
								},
							],
						},
					]),
				)
			}
			return Promise.resolve(chunkStream([{ choices: [{ delta: { content: "Done." } }] }]))
		})
		const client = {
			chat: { completions: { create } },
		} as unknown as OpenAI

		const chunks = []
		for await (const chunk of streamWithTools(client, "model", "Use one tool", [], { maxToolRounds: 2 })) {
			chunks.push(chunk)
		}

		expect(chunks.at(-1)).toEqual({ kind: "done", result: "Done." })
		expect(create).toHaveBeenCalledTimes(2)
	})

	it("heals exact repeated content loops by reissuing", async () => {
		let call = 0
		const create = vi.fn(() => {
			call++
			return Promise.resolve(
				call === 1
					? chunkStream([{ choices: [{ delta: { content: "abcabcabc" } }] }])
					: chunkStream([{ choices: [{ delta: { content: "Recovered." } }] }]),
			)
		})
		const client = {
			chat: { completions: { create } },
		} as unknown as OpenAI

		const chunks = []
		for await (const chunk of streamWithTools(client, "model", "loop", [], {
			loopGuard: { repeats: 3, checkIntervalMs: 0 },
		})) {
			chunks.push(chunk)
		}

		expect(chunks.at(-1)).toEqual({ kind: "done", result: "Recovered." })
		expect(create).toHaveBeenCalledTimes(2)
	})

	it("reports exact repeated reasoning loops even when reasoning is not emitted as task output", async () => {
		const create = vi.fn(() =>
			Promise.resolve(chunkStream([{ choices: [{ delta: { reasoning_content: "think-think-think-" } }] }])),
		)
		const client = {
			chat: { completions: { create } },
		} as unknown as OpenAI

		await expect(async () => {
			for await (const _chunk of streamWithTools(client, "model", "loop", [], {
				loopGuard: { repeats: 3, checkIntervalMs: 0 },
				loopProtection: { maxRetries: 1 },
			})) {
				// Drain the generator.
			}
		}).rejects.toBeInstanceOf(LLMOutputLoopError)
		expect(create).toHaveBeenCalledTimes(2)
	})

	it("recovers an XML tool call from a backend parse error and continues", async () => {
		let call = 0
		const create = vi.fn(() => {
			call++
			if (call === 1) {
				return Promise.resolve({
					[Symbol.asyncIterator]() {
						// Mirror llama.cpp throwing a tool-call parse error whose
						// message carries the raw <tool_call> text.
						return {
							next: () =>
								Promise.reject(
									new Error(
										'Failed to parse input at pos 12: <tool_call><function=missing_tool>{"x":1}</function></tool_call>',
									),
								),
						}
					},
				})
			}
			return Promise.resolve(chunkStream([{ choices: [{ delta: { content: "Done." } }] }]))
		})
		const client = {
			chat: { completions: { create } },
		} as unknown as OpenAI

		const chunks = []
		for await (const chunk of streamWithTools(client, "model", "prompt", [])) chunks.push(chunk)

		// Recovered the tool call instead of failing, so it ran a second round.
		expect(create).toHaveBeenCalledTimes(2)
		expect(chunks.find((c) => c.kind === "done")?.result).toBe("Done.")
	})

	it("does not inject a malformed (un-parseable) recovered tool call; rethrows instead", async () => {
		// Regression: a backend error carrying a truncated tool call ("{") must
		// not be turned into an assistant message with invalid arguments, which
		// the backend would then 500 on. The turn should fail cleanly.
		const create = vi.fn(() =>
			Promise.resolve({
				[Symbol.asyncIterator]() {
					return {
						next: () =>
							Promise.reject(
								new Error(
									"Failed to parse input at pos 2: <tool_call><function=todo_add>{</function></tool_call>",
								),
							),
					}
				},
			}),
		)
		const client = {
			chat: { completions: { create } },
		} as unknown as OpenAI

		await expect(async () => {
			for await (const _chunk of streamWithTools(client, "model", "prompt", [])) {
				// Drain the generator.
			}
		}).rejects.toThrow("Failed to parse input")
		// Only the failing round ran — no second round with a poisoned message.
		expect(create).toHaveBeenCalledTimes(1)
	})

	it("rethrows a backend error that carries no recoverable tool call", async () => {
		const client = {
			chat: {
				completions: {
					create: vi.fn(() =>
						Promise.resolve({
							[Symbol.asyncIterator]() {
								return {
									next: () => Promise.reject(new Error("Failed to parse input at pos 3: garbage")),
								}
							},
						}),
					),
				},
			},
		} as unknown as OpenAI

		await expect(async () => {
			for await (const _chunk of streamWithTools(client, "model", "prompt", [])) {
				// Drain the generator.
			}
		}).rejects.toThrow("Failed to parse input")
	})
})
