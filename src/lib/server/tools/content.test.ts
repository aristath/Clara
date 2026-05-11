import { beforeEach, describe, expect, it, vi } from "vitest"
import { getDefaultContentSummarizer } from "../content/extractive-summarizer"
import { getDefaultLlmContentSummarizer } from "../content/llm-summarizer"
import { readUrl } from "../content/url-cache"
import { contentTools } from "./content"
import type { ToolResult } from "./types"

vi.mock("../content/extractive-summarizer", () => ({
	getDefaultContentSummarizer: vi.fn(() => ({ id: "test", backend: "test", summarize: vi.fn() })),
}))

vi.mock("../content/llm-summarizer", () => ({
	getDefaultLlmContentSummarizer: vi.fn(() => ({ id: "llm", backend: "test", summarize: vi.fn() })),
}))

vi.mock("../content/url-cache", () => ({
	readUrl: vi.fn(),
}))

const mockGetDefaultContentSummarizer = vi.mocked(getDefaultContentSummarizer)
const mockGetDefaultLlmContentSummarizer = vi.mocked(getDefaultLlmContentSummarizer)
const mockReadUrl = vi.mocked(readUrl)
const readUrlTool = contentTools.find((tool) => tool.name === "read_url")

function expectToolResult(value: string | ToolResult): ToolResult {
	expect(typeof value).toBe("object")
	return value as ToolResult
}

describe("read_url tool output", () => {
	beforeEach(() => {
		mockReadUrl.mockReset()
	})

	it("returns extracted content by default when no summary is available", async () => {
		const summarizer = { id: "test", backend: "test", summarize: vi.fn() }
		const fallback = { id: "llm", backend: "test", summarize: vi.fn() }
		mockGetDefaultContentSummarizer.mockReturnValueOnce(summarizer)
		mockGetDefaultLlmContentSummarizer.mockReturnValueOnce(fallback)
		mockReadUrl.mockResolvedValueOnce({
			url: "https://example.com/article",
			cacheStatus: "hit",
			summary: "",
			content: "# Article\n\nUseful content.",
			createdAt: 1,
			lastAccessed: 2,
		})

		const result = expectToolResult(await readUrlTool!.execute({ url: "https://example.com/article" }))

		expect(mockReadUrl).toHaveBeenCalledWith("https://example.com/article", {
			refresh: false,
			summarizer,
			summaryFallbackSummarizer: fallback,
		})
		expect(result.text).toContain("## Content")
		expect(result.text).toContain("Useful content.")
	})

	it("keeps full content out of the default response when a summary is available", async () => {
		mockReadUrl.mockResolvedValueOnce({
			url: "https://example.com/article",
			cacheStatus: "hit",
			summary: "Concise summary.",
			content: "# Article\n\nFull content.",
			createdAt: 1,
			lastAccessed: 2,
		})

		const result = expectToolResult(await readUrlTool!.execute({ url: "https://example.com/article" }))

		expect(result.text).toContain("## Summary")
		expect(result.text).toContain("Concise summary.")
		expect(result.text).not.toContain("## Content")
		expect(result.text).not.toContain("Full content.")
	})

	it("includes full content on request even when a summary is available", async () => {
		mockReadUrl.mockResolvedValueOnce({
			url: "https://example.com/article",
			cacheStatus: "hit",
			summary: "Concise summary.",
			content: "# Article\n\nFull content.",
			createdAt: 1,
			lastAccessed: 2,
		})

		const result = expectToolResult(await readUrlTool!.execute({
			url: "https://example.com/article",
			include_content: true,
		}))

		expect(result.text).toContain("## Summary")
		expect(result.text).toContain("## Content")
		expect(result.text).toContain("Full content.")
	})

	it("rejects non-string URL arguments", async () => {
		await expect(readUrlTool!.execute({ url: { href: "https://example.com" } })).rejects.toThrow(/url must be a string/)
		expect(mockReadUrl).not.toHaveBeenCalled()
	})
})
