import { describe, expect, it, vi, afterEach } from "vitest"
import { summarizeUrlMarkdown } from "./url-summary"

afterEach(() => {
	vi.useRealTimers()
})

describe("summarizeUrlMarkdown", () => {
	it("passes URL markdown through the generic content summarizer contract", async () => {
		const summarizer = {
			id: "test-summarizer",
			backend: "test",
			summarize: vi.fn(async () => "  ## Summary\n\nSelected source sentences.  "),
		}

		const result = await summarizeUrlMarkdown({
			url: "https://example.com/article",
			title: "Article",
			content: "# Article\n\nBody",
		}, summarizer)

		expect(result).toBe("## Summary\n\nSelected source sentences.")
		expect(summarizer.summarize).toHaveBeenCalledWith({
			content: "# Article\n\nBody",
			format: "markdown",
			source: {
				url: "https://example.com/article",
				title: "Article",
			},
		}, expect.any(AbortSignal))
	})

	it("passes an abort signal to the summarizer when the timeout fires", async () => {
		vi.useFakeTimers()
		const seen: { signal?: AbortSignal } = {}
		const promise = summarizeUrlMarkdown({
			url: "https://example.com/article",
			title: "Article",
			content: "# Article\n\nBody",
		}, {
			id: "stuck",
			backend: "test",
			summarize: async (_input, signal) => {
				seen.signal = signal
				return new Promise<string>(() => {})
			},
		}, 10)
		const assertion = expect(promise).rejects.toThrow("URL summary timed out after 1s")

		await vi.advanceTimersByTimeAsync(10)

		await assertion
		expect(seen.signal?.aborted).toBe(true)
	})
})
