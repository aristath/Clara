import { describe, expect, it, vi } from "vitest"
import { createLlmContentSummarizer } from "./llm-summarizer"

describe("LLM content summarizer", () => {
	it("uses the simple article-summary prompt", async () => {
		const create = vi.fn(async () => ({
			choices: [{ message: { content: "  Short summary.  " } }],
		}))
		const summarizer = createLlmContentSummarizer({
			loadSettings: vi.fn(async () => ({
				llmBaseUrl: "http://llm.test/v1",
				llmApiKey: "key",
				defaultModel: "test-model",
				mcpServers: [],
				contextSize: 0,
				workspace: "/tmp/workspace",
			})),
			createClient: vi.fn(() => ({
				chat: { completions: { create } },
			}) as never),
		})

		const result = await summarizer.summarize({
			content: "# Article\n\nUseful content.",
			format: "markdown",
		}, new AbortController().signal)

		expect(result).toBe("Short summary.")
		expect(create).toHaveBeenCalledWith({
			model: "test-model",
			messages: [{ role: "user", content: "Summarize this article in a paragraph.\n\n# Article\n\nUseful content." }],
		}, { signal: expect.any(AbortSignal) })
	})

	it("fails when no default model is configured", async () => {
		const summarizer = createLlmContentSummarizer({
			loadSettings: vi.fn(async () => ({
				llmBaseUrl: "http://llm.test/v1",
				llmApiKey: "key",
				defaultModel: "",
				mcpServers: [],
				contextSize: 0,
				workspace: "/tmp/workspace",
			})),
		})

		await expect(summarizer.summarize({
			content: "Article",
			format: "markdown",
		}, new AbortController().signal)).rejects.toThrow(/No default model configured/)
	})
})
