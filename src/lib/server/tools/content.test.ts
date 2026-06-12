import { beforeEach, describe, expect, it, vi } from "vitest"
import { readArticle } from "../content/url-summarizer-client"
import { contentTools } from "./content"
import type { ToolResult } from "./types"

vi.mock("../core/settings", () => ({
	loadSettings: vi.fn(() => Promise.resolve({ urlSummarizerBaseUrl: "http://summarizer.test" })),
}))

vi.mock("../content/url-summarizer-client", () => ({
	readArticle: vi.fn(),
}))

const mockReadArticle = vi.mocked(readArticle)
const readUrlTool = contentTools.find((tool) => tool.name === "read_url")

function expectToolResult(value: string | ToolResult): ToolResult {
	expect(typeof value).toBe("object")
	return value as ToolResult
}

describe("read_url tool output", () => {
	beforeEach(() => {
		mockReadArticle.mockReset()
	})

	it("returns extracted content by default when no summary is available", async () => {
		mockReadArticle.mockResolvedValueOnce({
			ok: true,
			url: "https://example.com/article",
			finalUrl: "https://example.com/article",
			title: "Article",
			cacheStatus: "hit",
			status: "ok",
			method: "cache",
			summary: "",
			content: "# Article\n\nUseful content.",
			contentChars: 27,
			summaryChars: 0,
			attempts: [],
		})

		const result = expectToolResult(await readUrlTool!.execute({ url: "https://example.com/article" }))

		expect(mockReadArticle).toHaveBeenCalledWith(
			{ urlSummarizerBaseUrl: "http://summarizer.test" },
			{
				url: "https://example.com/article",
				refresh: false,
				includeContent: true,
			},
		)
		expect(result.text).toContain("## Content")
		expect(result.text).toContain("Useful content.")
	})

	it("keeps full content out of the default response when a summary is available", async () => {
		mockReadArticle.mockResolvedValueOnce({
			ok: true,
			url: "https://example.com/article",
			finalUrl: "https://example.com/article",
			title: "Article",
			cacheStatus: "hit",
			status: "ok",
			method: "cache",
			summary: "Concise summary.",
			content: "# Article\n\nFull content.",
			contentChars: 23,
			summaryChars: 16,
			attempts: [],
		})

		const result = expectToolResult(await readUrlTool!.execute({ url: "https://example.com/article" }))

		expect(result.text).toContain("## Summary")
		expect(result.text).toContain("Concise summary.")
		expect(result.text).not.toContain("## Content")
		expect(result.text).not.toContain("Full content.")
	})

	it("includes full content on request even when a summary is available", async () => {
		mockReadArticle.mockResolvedValueOnce({
			ok: true,
			url: "https://example.com/article",
			finalUrl: "https://example.com/article",
			title: "Article",
			cacheStatus: "hit",
			status: "ok",
			method: "cache",
			summary: "Concise summary.",
			content: "# Article\n\nFull content.",
			contentChars: 23,
			summaryChars: 16,
			attempts: [],
		})

		const result = expectToolResult(
			await readUrlTool!.execute({
				url: "https://example.com/article",
				include_content: true,
			}),
		)

		expect(result.text).toContain("## Summary")
		expect(result.text).toContain("## Content")
		expect(result.text).toContain("Full content.")
	})

	it("rejects non-string URL arguments", async () => {
		await expect(readUrlTool!.execute({ url: { href: "https://example.com" } })).rejects.toThrow()
		expect(mockReadArticle).not.toHaveBeenCalled()
	})
})
