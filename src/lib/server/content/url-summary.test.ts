import { describe, expect, it, vi, afterEach } from "vitest"
import { summarizeUrlMarkdown } from "./url-summary"

afterEach(() => {
	vi.useRealTimers()
})

describe("summarizeUrlMarkdown", () => {
	it("passes an abort signal to the summarizer when the timeout fires", async () => {
		vi.useFakeTimers()
		const seen: { signal?: AbortSignal } = {}
		const promise = summarizeUrlMarkdown({
			url: "https://example.com/article",
			title: "Article",
			content: "# Article\n\nBody",
		}, async (_input, signal) => {
			seen.signal = signal
			return new Promise<string>(() => {})
		}, 10)
		const assertion = expect(promise).rejects.toThrow("URL summary timed out after 1s")

		await vi.advanceTimersByTimeAsync(10)

		await assertion
		expect(seen.signal?.aborted).toBe(true)
	})
})
