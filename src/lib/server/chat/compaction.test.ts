import { describe, expect, it, vi } from "vitest"
import type OpenAI from "openai"
import { compactConversation, estimateTokens } from "./compaction"
import { llmString } from "../llm/strings"

describe("estimateTokens", () => {
	it("counts text across plain and multipart chat messages", () => {
		expect(
			estimateTokens([
				{ role: "user", content: "hello" },
				{ role: "assistant", content: [{ type: "text", text: "world!" }] },
			]),
		).toBe(Math.ceil(11 / 3.5))
	})
})

describe("compactConversation", () => {
	it("summarizes user-visible turns without think blocks", async () => {
		const create = vi.fn(() =>
			Promise.resolve({
				async *[Symbol.asyncIterator]() {
					await Promise.resolve()
					yield { choices: [{ delta: { content: "summary" } }] }
				},
			}),
		)
		const client = {
			chat: { completions: { create } },
		} as unknown as OpenAI

		const compacted = await compactConversation(
			client,
			"model",
			[
				{ role: "system", content: "system prompt" },
				{ role: "user", content: "question" },
				{ role: "assistant", content: "<think>hidden</think>answer" },
			],
			"final",
		)

		expect(compacted).toEqual([
			{ role: "user", content: llmString("compaction.continuation_user") },
			{ role: "assistant", content: llmString("compaction.continuation_assistant", { summary: "summary" }) },
		])
		const calls = create.mock.calls as unknown as [OpenAI.Chat.ChatCompletionCreateParamsStreaming][]
		const request = calls[0][0]
		expect(request.stream).toBe(true)
		expect(request.messages[0]?.content).toContain("User: question")
		expect(request.messages[0]?.content).toContain("Assistant: answer")
		expect(request.messages[0]?.content).toContain("Assistant: final")
		expect(request.messages[0]?.content).not.toContain("hidden")
		expect(request.messages[0]?.content).not.toContain("system prompt")
	})

	it("includes tool results and tool-call names in the summary input", async () => {
		const create = vi.fn(() =>
			Promise.resolve({
				async *[Symbol.asyncIterator]() {
					await Promise.resolve()
					yield { choices: [{ delta: { content: "summary" } }] }
				},
			}),
		)
		const client = { chat: { completions: { create } } } as unknown as OpenAI

		await compactConversation(
			client,
			"model",
			[
				{ role: "user", content: "reboot the box" },
				{
					role: "assistant",
					content: null,
					tool_calls: [{ id: "c1", type: "function", function: { name: "run_shell", arguments: "{}" } }],
				},
				{ role: "tool", tool_call_id: "c1", content: "Rebooting now." },
			],
			"done",
		)

		const calls = create.mock.calls as unknown as [OpenAI.Chat.ChatCompletionCreateParamsStreaming][]
		const prompt = calls[0][0].messages[0]?.content
		expect(prompt).toContain("Called tools: run_shell")
		expect(prompt).toContain("Tool result: Rebooting now.")
	})
})
