import { describe, expect, it, vi } from "vitest"
import { createExtractiveContentSummarizer } from "./extractive-summarizer"

function embeddingTensor(rows: number[][]) {
	return {
		dims: [rows.length, rows[0]?.length ?? 0],
		data: rows.flat(),
		dispose: vi.fn(),
	}
}

describe("extractive content summarizer", () => {
	it("selects source sentences and keeps them in article order", async () => {
		const extractor = vi.fn(async () => embeddingTensor([
			[1, 0],
			[0.7, 0.7],
			[0, 1],
		]))
		const summarizer = createExtractiveContentSummarizer({
			maxSummarySentences: 2,
			minSentenceChars: 1,
		}, {
			loadTransformers: async () => ({
				env: {},
				pipeline: async () => extractor,
			}),
		})

		const summary = await summarizer.summarize({
			format: "markdown",
			content: [
				"# Example",
				"",
				"Alpha revenue expanded in Europe.",
				"Margin guidance improved across the company.",
				"Debt refinancing remains the main risk.",
			].join("\n"),
		}, new AbortController().signal)

		expect(summary).toBe([
			"## Summary",
			"",
			"- Alpha revenue expanded in Europe.",
			"- Margin guidance improved across the company.",
		].join("\n"))
		expect(extractor).toHaveBeenCalledWith([
			"passage: Alpha revenue expanded in Europe.",
			"passage: Margin guidance improved across the company.",
			"passage: Debt refinancing remains the main risk.",
		], { pooling: "mean", normalize: true })
	})

	it("does not call the model when there are no usable source sentences", async () => {
		const extractor = vi.fn()
		const summarizer = createExtractiveContentSummarizer({
			minSentenceChars: 20,
		}, {
			loadTransformers: async () => ({
				env: {},
				pipeline: async () => extractor,
			}),
		})

		const summary = await summarizer.summarize({
			format: "text",
			content: "Too short.",
		}, new AbortController().signal)

		expect(summary).toBe("")
		expect(extractor).not.toHaveBeenCalled()
	})

	it("skips oversized source sentences instead of emitting huge bullets", async () => {
		const extractor = vi.fn(async () => embeddingTensor([
			[1, 0],
			[0, 1],
		]))
		const summarizer = createExtractiveContentSummarizer({
			maxSentenceChars: 80,
			maxSummarySentences: 2,
			minSentenceChars: 1,
		}, {
			loadTransformers: async () => ({
				env: {},
				pipeline: async () => extractor,
			}),
		})

		const summary = await summarizer.summarize({
			format: "text",
			content: [
				"Useful aircraft demand improved.",
				`This sentence is intentionally too long to be useful as a summary bullet because it contains sprawling scraped page text ${"x".repeat(120)}.`,
				"Execution risk remains important.",
			].join(" "),
		}, new AbortController().signal)

		expect(summary).toBe([
			"## Summary",
			"",
			"- Useful aircraft demand improved.",
			"- Execution risk remains important.",
		].join("\n"))
		expect(extractor).toHaveBeenCalledWith([
			"passage: Useful aircraft demand improved.",
			"passage: Execution risk remains important.",
		], { pooling: "mean", normalize: true })
	})

	it("surfaces unexpected embedding shapes instead of fabricating a summary", async () => {
		const summarizer = createExtractiveContentSummarizer({}, {
			loadTransformers: async () => ({
				env: {},
				pipeline: async () => vi.fn(async () => ({
					dims: [1, 2],
					data: [1, 0],
				})),
			}),
		})

		await expect(summarizer.summarize({
			format: "text",
			content: "First useful sentence has enough substance. Second useful sentence also has enough substance.",
		}, new AbortController().signal)).rejects.toThrow(/Unexpected embedding tensor shape/)
	})
})
