import { afterEach, describe, expect, it, vi } from "vitest"
import {
	CONTENT_SUMMARY_TIMEOUT_MS,
	normalizedContentSummaryTimeoutMs,
	summarizeContent,
} from "./summarizer"

afterEach(() => {
	vi.useRealTimers()
})

describe("content summarizer", () => {
	it("returns an empty summary when no summarizer is configured", async () => {
		await expect(summarizeContent({
			content: "# Article\n\nBody",
			format: "markdown",
		})).resolves.toBe("")
	})

	it("normalizes summary timeout values", () => {
		expect(normalizedContentSummaryTimeoutMs(undefined)).toBe(CONTENT_SUMMARY_TIMEOUT_MS)
		expect(normalizedContentSummaryTimeoutMs(Number.NaN)).toBe(CONTENT_SUMMARY_TIMEOUT_MS)
		expect(normalizedContentSummaryTimeoutMs(0)).toBe(1)
		expect(normalizedContentSummaryTimeoutMs(CONTENT_SUMMARY_TIMEOUT_MS + 1)).toBe(CONTENT_SUMMARY_TIMEOUT_MS)
	})

	it("times out even if the backend ignores the abort signal", async () => {
		vi.useFakeTimers()
		const promise = summarizeContent({
			content: "Long content",
			format: "text",
		}, {
			id: "stuck",
			backend: "test",
			summarize: async () => new Promise<string>(() => {}),
		}, 10, "Test summary")

		const assertion = expect(promise).rejects.toThrow("Test summary timed out after 1s")
		await vi.advanceTimersByTimeAsync(10)
		await assertion
	})
})
