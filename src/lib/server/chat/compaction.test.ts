import { describe, expect, it, vi } from "vitest"
import type OpenAI from "openai"
import { compactConversation, estimateTokens } from "./compaction"

describe("estimateTokens", () => {
	it("counts text across plain and multipart chat messages", () => {
		expect(estimateTokens([
			{ role: "user", content: "hello" },
			{ role: "assistant", content: [{ type: "text", text: "world!" }] },
		])).toBe(Math.ceil(11 / 3.5))
	})
})

describe("compactConversation", () => {
	it("summarizes user-visible turns without think blocks", async () => {
		const create = vi.fn(async () => ({
			choices: [{ message: { content: "summary" } }],
		}))
		const client = {
			chat: { completions: { create } },
		} as unknown as OpenAI

		const compacted = await compactConversation(client, "model", [
			{ role: "system", content: "system prompt" },
			{ role: "user", content: "question" },
			{ role: "assistant", content: "<think>hidden</think>answer" },
		], "final")

		expect(compacted).toEqual([
			{ role: "user", content: "[Previous conversation has been summarized to free up context.]" },
			{ role: "assistant", content: "Summary of our conversation so far:\n\nsummary" },
		])
		const calls = create.mock.calls as unknown as Array<[OpenAI.Chat.ChatCompletionCreateParamsNonStreaming]>
		const request = calls[0][0]
		expect(request.messages[0]?.content).toContain("User: question")
		expect(request.messages[0]?.content).toContain("Assistant: answer")
		expect(request.messages[0]?.content).toContain("Assistant: final")
		expect(request.messages[0]?.content).not.toContain("hidden")
		expect(request.messages[0]?.content).not.toContain("system prompt")
	})
})
