import { describe, expect, it, vi } from "vitest"
import { normalizeUrlSummarizerBaseUrl, readArticle } from "./url-summarizer-client"

describe("normalizeUrlSummarizerBaseUrl", () => {
	it("uses the local service by default", () => {
		expect(normalizeUrlSummarizerBaseUrl({})).toBe("http://127.0.0.1:8890")
	})

	it("trims a configured service URL", () => {
		expect(normalizeUrlSummarizerBaseUrl({ urlSummarizerBaseUrl: " http://192.168.1.22:8890/ " })).toBe(
			"http://192.168.1.22:8890",
		)
	})

	it("rejects non-http service URLs", () => {
		expect(() => normalizeUrlSummarizerBaseUrl({ urlSummarizerBaseUrl: "file:///tmp/x" })).toThrow(/http/)
	})
})

describe("readArticle", () => {
	it("posts to the service and returns the normalized article response", async () => {
		const fetchImpl = vi.fn(() =>
			Promise.resolve(
				new Response(
					JSON.stringify({
						ok: true,
						url: "https://example.com/a",
						finalUrl: "https://example.com/a",
						title: "Example",
						summary: "Summary",
						content: "Content",
						contentChars: 7,
						summaryChars: 7,
						cacheStatus: "miss",
						status: "ok",
						method: "http",
						attempts: [{ method: "http", ok: true, reason: "ok" }],
					}),
					{ status: 200, headers: { "Content-Type": "application/json" } },
				),
			),
		)

		const result = await readArticle(
			{ urlSummarizerBaseUrl: "http://summarizer.test/" },
			{ url: "https://example.com/a", refresh: true, includeContent: true },
			fetchImpl,
		)

		expect(fetchImpl).toHaveBeenCalledWith(
			"http://summarizer.test/v1/articles/read",
			expect.objectContaining({
				method: "POST",
				body: JSON.stringify({
					url: "https://example.com/a",
					refresh: true,
					includeContent: true,
				}),
			}),
		)
		expect(result).toMatchObject({
			ok: true,
			title: "Example",
			cacheStatus: "miss",
			method: "http",
			content: "Content",
		})
	})

	it("throws when the service returns an article failure", async () => {
		const fetchImpl = vi.fn(() =>
			Promise.resolve(
				new Response(
					JSON.stringify({
						ok: false,
						url: "https://example.com/a",
						finalUrl: "",
						title: "",
						summary: "",
						contentChars: 0,
						summaryChars: 0,
						cacheStatus: "miss",
						status: "extraction_failed",
						method: "obscura",
						error: "http: insufficient paragraphs; obscura: insufficient paragraphs",
						attempts: [],
					}),
					{ status: 200, headers: { "Content-Type": "application/json" } },
				),
			),
		)

		await expect(
			readArticle(
				{ urlSummarizerBaseUrl: "http://summarizer.test" },
				{ url: "https://example.com/a" },
				fetchImpl as unknown as typeof fetch,
			),
		).rejects.toThrow(/insufficient paragraphs/)
	})
})
