import { describe, expect, it, vi } from "vitest"
import { homedir } from "node:os"
import type OpenAI from "openai"
import { autonomyToolUseError, streamWithTools, type AutonomyToolUseState } from "./tool-loop"
import { LLMOutputLoopError } from "./repetition-guard"

function chunkStream(chunks: unknown[]) {
	return {
		*[Symbol.asyncIterator]() {
			for (const chunk of chunks) yield chunk
		},
	}
}

describe("streamWithTools", () => {
	it("exposes the weekday in model-visible date guidance", async () => {
		const create = vi.fn(() => Promise.resolve(chunkStream([{ choices: [{ delta: { content: "Done." } }] }])))
		const client = {
			chat: { completions: { create } },
		} as unknown as OpenAI

		vi.useFakeTimers()
		vi.setSystemTime(new Date(2026, 5, 22, 9, 8, 7))
		try {
			for await (const _chunk of streamWithTools(client, "model", "prompt", [])) {
				// Drain the generator.
			}
		} finally {
			vi.useRealTimers()
		}

		const request = (create.mock.calls[0] as unknown[])?.[0] as OpenAI.Chat.ChatCompletionCreateParamsStreaming
		const system = request.messages[0]?.content
		expect(system).toContain("2026-06-22 09:08:07 (Monday)")
	})

	it("hardens autonomy against calendar mutation and notification spam", () => {
		const state: AutonomyToolUseState = { notifyUserCount: 0 }

		expect(autonomyToolUseError("event_item_change", state)).toContain("may not mutate calendar events")
		expect(autonomyToolUseError("notify_user", state)).toBeNull()
		expect(autonomyToolUseError("notify_user", state)).toContain("at most one user notification")
	})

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

	it("rethrows a backend error instead of recovering tool calls from its text", async () => {
		// Tool-call parsing is the backend's job (native tool_calls via jinja);
		// there is deliberately no app-side recovery, so a stream error always
		// surfaces rather than being mined for <tool_call> text.
		const create = vi.fn(() =>
			Promise.resolve({
				[Symbol.asyncIterator]() {
					return {
						next: () =>
							Promise.reject(
								new Error(
									'Failed to parse input at pos 12: <tool_call><function=missing_tool>{"x":1}</function></tool_call>',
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
