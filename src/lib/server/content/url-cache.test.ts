import { afterEach, describe, expect, it, vi } from "vitest"
import { createAppDb } from "../core/app-db"
import {
	URL_CACHE_MAX_AGE_MS,
	URL_CACHE_MAX_IDLE_MS,
	URL_CACHE_IN_FLIGHT_STALE_MS,
	URL_CACHE_SUMMARY_TIMEOUT_MS,
	fetchUrlMarkdown,
	getUrlCacheEntry,
	pruneUrlCache,
	readUrl,
} from "./url-cache"
import type { ContentSummarizer } from "./summarizer"

afterEach(() => {
	vi.unstubAllGlobals()
	vi.useRealTimers()
})

function testArticleHtml(): string {
	const words = Array.from({ length: 180 }, (_, index) => `word${index}`).join(" ")
	const paragraph = `This article has enough unique long lived content for extraction quality checks. ${words}.`
	return `<!doctype html>
		<html>
			<head><title>Durable Test Article</title></head>
			<body>
				<article>
					<h1>Durable Test Article</h1>
					<p>${paragraph}</p>
					<p>${paragraph}</p>
					<p>${paragraph}</p>
				</article>
			</body>
		</html>`
}

function testSummarizer(summary: string | ((input: Parameters<ContentSummarizer["summarize"]>[0]) => string | Promise<string>)): ContentSummarizer {
	return {
		id: "test-summarizer",
		backend: "test",
		summarize: vi.fn(async (input) => typeof summary === "function" ? summary(input) : summary),
	}
}

describe("url cache", () => {
	it("uses a fixed in-flight stale window", () => {
		expect(URL_CACHE_IN_FLIGHT_STALE_MS).toBe(15 * 60 * 1000)
	})

	it("fetches, summarizes, stores, and reuses URL content", async () => {
		const handle = createAppDb(":memory:")
		const fetchMarkdown = vi.fn(async (url: string) => ({
			ok: true as const,
			url,
			finalUrl: url,
			title: "Example",
			content: "# Example\n\nDurable article markdown.",
			method: "http" as const,
			attempts: [],
		}))
		const summarizer = testSummarizer("## Summary\n\nReusable markdown summary.")

		const first = await readUrl("https://example.com/article#section", {
			db: handle.db,
			now: 1000,
			fetchMarkdown,
			summarizer,
		})
		expect(first).toMatchObject({
			url: "https://example.com/article",
			cacheStatus: "miss",
			content: "# Example\n\nDurable article markdown.",
			summary: "## Summary\n\nReusable markdown summary.",
			createdAt: 1000,
			lastAccessed: 1000,
		})

		const second = await readUrl("https://example.com/article#other", {
			db: handle.db,
			now: 2000,
			fetchMarkdown,
			summarizer,
		})
		expect(second).toMatchObject({
			url: "https://example.com/article",
			cacheStatus: "hit",
			createdAt: 1000,
			lastAccessed: 2000,
		})
		expect(fetchMarkdown).toHaveBeenCalledTimes(1)
		expect(summarizer.summarize).toHaveBeenCalledTimes(1)
	})

	it("uses cached content even when no summary exists", async () => {
		const handle = createAppDb(":memory:")
		handle.db.prepare(`
			INSERT INTO url_cache (url, summary, content, created_at, last_accessed)
			VALUES (?, '', ?, ?, ?)
		`).run("https://example.com/a", "# Cached\n\nContent", 1000, 1000)
		const fetchMarkdown = vi.fn()
		const summarizer = testSummarizer("## New summary")

		const result = await readUrl("https://example.com/a", {
			db: handle.db,
			now: 2000,
			fetchMarkdown,
			summarizer,
		})

		expect(result.cacheStatus).toBe("hit")
		expect(result.summary).toBe("")
		expect(result.content).toBe("# Cached\n\nContent")
		expect(fetchMarkdown).not.toHaveBeenCalled()
		expect(summarizer.summarize).not.toHaveBeenCalled()
	})

	it("keeps fetched content when summarization fails", async () => {
		const handle = createAppDb(":memory:")
		const fetchMarkdown = vi.fn(async (url: string) => ({
			ok: true as const,
			url,
			finalUrl: url,
			title: "Example",
			content: "# Example\n\nFetched markdown stays cached.",
			method: "http" as const,
			attempts: [],
		}))
		const failingSummarizer: ContentSummarizer = {
			id: "failing-summary",
			backend: "test",
			summarize: vi.fn(async () => {
				throw new Error("llm unavailable")
			}),
		}

		const result = await readUrl("https://example.com/article", {
			db: handle.db,
			now: 1000,
			fetchMarkdown,
			summarizer: failingSummarizer,
		})

		expect(result).toMatchObject({
			cacheStatus: "miss",
			summary: "",
			content: "# Example\n\nFetched markdown stays cached.",
		})
		expect(getUrlCacheEntry("https://example.com/article", handle.db)).toMatchObject({
			url: "https://example.com/article",
			summary: "",
			content: "# Example\n\nFetched markdown stays cached.",
		})
		expect(handle.db.prepare(`SELECT in_flight FROM url_cache WHERE url = ?`).get("https://example.com/article")).toMatchObject({
			in_flight: 0,
		})

		const recovered = await readUrl("https://example.com/article", {
			db: handle.db,
			now: 2000,
			fetchMarkdown,
			summarizer: testSummarizer("## Recovered summary"),
		})
		expect(recovered.cacheStatus).toBe("hit")
		expect(recovered.summary).toBe("")
		expect(fetchMarkdown).toHaveBeenCalledTimes(1)
	})

	it("uses the fallback summarizer when the primary summarizer fails", async () => {
		const handle = createAppDb(":memory:")
		const fetchMarkdown = vi.fn(async (url: string) => ({
			ok: true as const,
			url,
			finalUrl: url,
			title: "Example",
			content: "# Example\n\nFetched markdown can still be summarized.",
			method: "http" as const,
			attempts: [],
		}))
		const primary: ContentSummarizer = {
			id: "primary",
			backend: "test",
			summarize: vi.fn(async () => {
				throw new Error("primary unavailable")
			}),
		}
		const fallback = testSummarizer("LLM summary.")

		const result = await readUrl("https://example.com/fallback", {
			db: handle.db,
			now: 1000,
			fetchMarkdown,
			summarizer: primary,
			summaryFallbackSummarizer: fallback,
		})

		expect(result).toMatchObject({
			cacheStatus: "miss",
			summary: "LLM summary.",
			content: "# Example\n\nFetched markdown can still be summarized.",
		})
		expect(primary.summarize).toHaveBeenCalledTimes(1)
		expect(fallback.summarize).toHaveBeenCalledTimes(1)
		expect(getUrlCacheEntry("https://example.com/fallback", handle.db)).toMatchObject({
			summary: "LLM summary.",
		})
	})

	it("uses the fallback summarizer when the primary summarizer returns nothing", async () => {
		const handle = createAppDb(":memory:")
		const fetchMarkdown = vi.fn(async (url: string) => ({
			ok: true as const,
			url,
			finalUrl: url,
			title: "Example",
			content: "# Example\n\nFetched markdown can still be summarized.",
			method: "http" as const,
			attempts: [],
		}))
		const fallback = testSummarizer("LLM summary from empty primary.")

		const result = await readUrl("https://example.com/empty-primary", {
			db: handle.db,
			now: 1000,
			fetchMarkdown,
			summarizer: testSummarizer(""),
			summaryFallbackSummarizer: fallback,
		})

		expect(result.summary).toBe("LLM summary from empty primary.")
		expect(fallback.summarize).toHaveBeenCalledTimes(1)
	})

	it("times out summary generation and leaves fetched content reusable", async () => {
		vi.useFakeTimers()
		const handle = createAppDb(":memory:")
		const fetchMarkdown = vi.fn(async (url: string) => ({
			ok: true as const,
			url,
			finalUrl: url,
			title: "Example",
			content: "# Example\n\nFetched markdown survives a stuck summary.",
			method: "http" as const,
			attempts: [],
		}))

		const promise = readUrl("https://example.com/slow-summary", {
			db: handle.db,
			fetchMarkdown,
			summarizer: {
				id: "stuck-summary",
				backend: "test",
				summarize: async () => new Promise<string>(() => {}),
			},
			summaryTimeoutMs: 10,
		})

		await vi.advanceTimersByTimeAsync(10)
		await expect(promise).resolves.toMatchObject({
			cacheStatus: "miss",
			summary: "",
			content: "# Example\n\nFetched markdown survives a stuck summary.",
		})

		expect(getUrlCacheEntry("https://example.com/slow-summary", handle.db)).toMatchObject({
			summary: "",
			content: "# Example\n\nFetched markdown survives a stuck summary.",
		})
		expect(handle.db.prepare(`SELECT in_flight FROM url_cache WHERE url = ?`).get("https://example.com/slow-summary")).toMatchObject({
			in_flight: 0,
		})
	})

	it("clamps custom summary timeouts to the 5 minute limit", async () => {
		vi.useFakeTimers()
		const handle = createAppDb(":memory:")
		const fetchMarkdown = vi.fn(async (url: string) => ({
			ok: true as const,
			url,
			finalUrl: url,
			title: "Example",
			content: "# Example\n\nFetched markdown with an over-large summary timeout.",
			method: "http" as const,
			attempts: [],
		}))
		let settled = false
		const promise = readUrl("https://example.com/clamped-summary", {
			db: handle.db,
			fetchMarkdown,
			summarizer: {
				id: "stuck-summary",
				backend: "test",
				summarize: async () => new Promise<string>(() => {}),
			},
			summaryTimeoutMs: URL_CACHE_SUMMARY_TIMEOUT_MS * 2,
		})
		promise.finally(() => {
			settled = true
		})

		await vi.advanceTimersByTimeAsync(URL_CACHE_SUMMARY_TIMEOUT_MS - 1)
		expect(settled).toBe(false)
		await vi.advanceTimersByTimeAsync(1)
		await expect(promise).resolves.toMatchObject({
			cacheStatus: "miss",
			summary: "",
			content: "# Example\n\nFetched markdown with an over-large summary timeout.",
		})
	})

	it("waits for an in-flight URL read instead of refetching the same URL", async () => {
		const handle = createAppDb(":memory:")
		let releaseFetch!: () => void
		const fetchReleased = new Promise<void>((resolve) => {
			releaseFetch = resolve
		})
		const fetchMarkdown = vi.fn(async (url: string) => {
			await fetchReleased
			return {
				ok: true as const,
				url,
				finalUrl: url,
				title: "Example",
				content: "# Example\n\nShared fetched markdown.",
				method: "http" as const,
				attempts: [],
			}
		})
		const summarizer = testSummarizer("## Shared summary")

		const first = readUrl("https://example.com/shared", {
			db: handle.db,
			fetchMarkdown,
			summarizer,
			inFlightPollMs: 1,
		})
		await vi.waitFor(() => expect(fetchMarkdown).toHaveBeenCalledTimes(1))

		const second = readUrl("https://example.com/shared#section", {
			db: handle.db,
			fetchMarkdown,
			summarizer,
			inFlightPollMs: 1,
		})
		await new Promise((resolve) => setTimeout(resolve, 5))
		expect(fetchMarkdown).toHaveBeenCalledTimes(1)

		releaseFetch()
		await expect(first).resolves.toMatchObject({ cacheStatus: "miss" })
		await expect(second).resolves.toMatchObject({ cacheStatus: "hit" })
		expect(fetchMarkdown).toHaveBeenCalledTimes(1)
		expect(summarizer.summarize).toHaveBeenCalledTimes(1)
	})

	it("does not take over an active in-flight URL before the stale window", async () => {
		const handle = createAppDb(":memory:")
		const now = Date.now()
		handle.db.prepare(`
			INSERT INTO url_cache (url, summary, content, created_at, last_accessed, in_flight)
			VALUES (?, '', '', ?, ?, 1)
		`).run(
			"https://example.com/active-worker",
			now - URL_CACHE_MAX_AGE_MS - 1,
			now - Math.floor(URL_CACHE_IN_FLIGHT_STALE_MS / 2),
		)
		const fetchMarkdown = vi.fn()

		await expect(readUrl("https://example.com/active-worker", {
			db: handle.db,
			fetchMarkdown,
			inFlightPollMs: 1,
			inFlightWaitMs: 5,
		})).rejects.toThrow(/Timed out waiting for in-flight URL cache work/)

		expect(fetchMarkdown).not.toHaveBeenCalled()
		expect(handle.db.prepare(`SELECT in_flight FROM url_cache WHERE url = ?`).get("https://example.com/active-worker")).toMatchObject({
			in_flight: 1,
		})
	})

	it("takes over an abandoned in-flight URL after the stale window", async () => {
		const handle = createAppDb(":memory:")
		const now = Date.now()
		handle.db.prepare(`
			INSERT INTO url_cache (url, summary, content, created_at, last_accessed, in_flight)
			VALUES (?, '', '', ?, ?, 1)
		`).run(
			"https://example.com/abandoned-worker",
			now - URL_CACHE_MAX_AGE_MS - 1,
			now - URL_CACHE_IN_FLIGHT_STALE_MS - 1,
		)
		const fetchMarkdown = vi.fn(async (url: string) => ({
			ok: true as const,
			url,
			finalUrl: url,
			title: "Recovered",
			content: "# Recovered\n\nRecovered after stale in-flight work.",
			method: "http" as const,
			attempts: [],
		}))

		const result = await readUrl("https://example.com/abandoned-worker", {
			db: handle.db,
			fetchMarkdown,
			summarizer: testSummarizer("## Recovered summary"),
		})

		expect(result.cacheStatus).toBe("miss")
		expect(fetchMarkdown).toHaveBeenCalledTimes(1)
		expect(handle.db.prepare(`SELECT in_flight FROM url_cache WHERE url = ?`).get("https://example.com/abandoned-worker")).toMatchObject({
			in_flight: 0,
		})
	})

	it("prunes stale and expired rows", () => {
		const handle = createAppDb(":memory:")
		const now = 10_000_000_000
		const insert = handle.db.prepare(`
			INSERT INTO url_cache (url, summary, content, created_at, last_accessed, in_flight)
			VALUES (?, 'summary', 'content', ?, ?, ?)
		`)
		insert.run("https://example.com/old", now - URL_CACHE_MAX_AGE_MS - 1, now, 0)
		insert.run("https://example.com/idle", now - 1000, now - URL_CACHE_MAX_IDLE_MS - 1, 0)
		insert.run("https://example.com/active", now - 1000, now - 1000, 0)
		insert.run("https://example.com/active-in-flight", now - URL_CACHE_MAX_AGE_MS - 1, now - 1000, 1)
		insert.run("https://example.com/stale-in-flight", now - URL_CACHE_MAX_AGE_MS - 1, now - URL_CACHE_IN_FLIGHT_STALE_MS - 1, 1)

		expect(pruneUrlCache(handle.db, now)).toBe(3)
		expect(getUrlCacheEntry("https://example.com/old", handle.db)).toBeNull()
		expect(getUrlCacheEntry("https://example.com/idle", handle.db)).toBeNull()
		expect(getUrlCacheEntry("https://example.com/stale-in-flight", handle.db)).toBeNull()
		expect(getUrlCacheEntry("https://example.com/active", handle.db)).toMatchObject({
			url: "https://example.com/active",
		})
		expect(getUrlCacheEntry("https://example.com/active-in-flight", handle.db)).toMatchObject({
			url: "https://example.com/active-in-flight",
		})
	})

	it("extracts markdown from a fetched HTML article", async () => {
		vi.stubGlobal("fetch", vi.fn(async () => new Response(testArticleHtml(), {
			status: 200,
			headers: { "content-type": "text/html; charset=utf-8" },
		})))

		const result = await fetchUrlMarkdown("https://example.com/article")

		expect(result.ok).toBe(true)
		if (!result.ok) return
		expect(result.title).toBe("Durable Test Article")
		expect(result.content).toContain("# Durable Test Article")
		expect(result.method).toBe("http")
	})

	it("falls back to default markdown fetch limits when numeric options are invalid", async () => {
		const warnings: Error[] = []
		const onWarning = (warning: Error) => warnings.push(warning)
		process.on("warning", onWarning)
		vi.stubGlobal("fetch", vi.fn(async () => new Response(testArticleHtml(), {
			status: 200,
			headers: { "content-type": "text/html; charset=utf-8" },
		})))

		try {
			const result = await fetchUrlMarkdown("https://example.com/article", {
				timeoutSeconds: Number.NaN,
				rawHtmlCapBytes: Number.NaN,
			})

			expect(result.ok).toBe(true)
			expect(warnings.map((warning) => warning.name)).not.toContain("TimeoutNaNWarning")
		} finally {
			process.off("warning", onWarning)
		}
	})
})
