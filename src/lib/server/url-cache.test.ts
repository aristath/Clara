import { afterEach, describe, expect, it, vi } from "vitest"
import { createAppDb } from "./app-db"
import {
	URL_CACHE_MAX_AGE_MS,
	URL_CACHE_MAX_IDLE_MS,
	fetchUrlMarkdown,
	getUrlCacheEntry,
	pruneUrlCache,
	readUrl,
} from "./url-cache"

afterEach(() => {
	vi.unstubAllGlobals()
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

describe("url cache", () => {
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
		const summarizeMarkdown = vi.fn(async () => "## Summary\n\nReusable markdown summary.")

		const first = await readUrl("https://example.com/article#section", {
			db: handle.db,
			now: 1000,
			fetchMarkdown,
			summarizeMarkdown,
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
			summarizeMarkdown,
		})
		expect(second).toMatchObject({
			url: "https://example.com/article",
			cacheStatus: "hit",
			createdAt: 1000,
			lastAccessed: 2000,
		})
		expect(fetchMarkdown).toHaveBeenCalledTimes(1)
		expect(summarizeMarkdown).toHaveBeenCalledTimes(1)
	})

	it("refreshes a missing summary without refetching content", async () => {
		const handle = createAppDb(":memory:")
		handle.db.prepare(`
			INSERT INTO url_cache (url, summary, content, created_at, last_accessed)
			VALUES (?, '', ?, ?, ?)
		`).run("https://example.com/a", "# Cached\n\nContent", 1000, 1000)
		const fetchMarkdown = vi.fn()
		const summarizeMarkdown = vi.fn(async () => "## New summary")

		const result = await readUrl("https://example.com/a", {
			db: handle.db,
			now: 2000,
			fetchMarkdown,
			summarizeMarkdown,
		})

		expect(result.cacheStatus).toBe("refreshed-summary")
		expect(result.summary).toBe("## New summary")
		expect(result.content).toBe("# Cached\n\nContent")
		expect(fetchMarkdown).not.toHaveBeenCalled()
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
		const failingSummary = vi.fn(async () => {
			throw new Error("llm unavailable")
		})

		await expect(readUrl("https://example.com/article", {
			db: handle.db,
			now: 1000,
			fetchMarkdown,
			summarizeMarkdown: failingSummary,
		})).rejects.toThrow("llm unavailable")

		expect(getUrlCacheEntry("https://example.com/article", handle.db)).toMatchObject({
			url: "https://example.com/article",
			summary: "",
			content: "# Example\n\nFetched markdown stays cached.",
		})

		const recovered = await readUrl("https://example.com/article", {
			db: handle.db,
			now: 2000,
			fetchMarkdown,
			summarizeMarkdown: vi.fn(async () => "## Recovered summary"),
		})
		expect(recovered.cacheStatus).toBe("refreshed-summary")
		expect(fetchMarkdown).toHaveBeenCalledTimes(1)
	})

	it("prunes stale and expired rows", () => {
		const handle = createAppDb(":memory:")
		const now = 10_000_000_000
		const insert = handle.db.prepare(`
			INSERT INTO url_cache (url, summary, content, created_at, last_accessed)
			VALUES (?, 'summary', 'content', ?, ?)
		`)
		insert.run("https://example.com/old", now - URL_CACHE_MAX_AGE_MS - 1, now)
		insert.run("https://example.com/idle", now - 1000, now - URL_CACHE_MAX_IDLE_MS - 1)
		insert.run("https://example.com/active", now - 1000, now - 1000)

		expect(pruneUrlCache(handle.db, now)).toBe(2)
		expect(getUrlCacheEntry("https://example.com/old", handle.db)).toBeNull()
		expect(getUrlCacheEntry("https://example.com/idle", handle.db)).toBeNull()
		expect(getUrlCacheEntry("https://example.com/active", handle.db)).toMatchObject({
			url: "https://example.com/active",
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
})
