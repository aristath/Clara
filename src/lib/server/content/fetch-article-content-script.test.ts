import { spawn } from "node:child_process"
import { fileURLToPath } from "node:url"
import { describe, expect, it, vi } from "vitest"
import { fetchArticleContent } from "../../../../scripts/fetch-article-content.mjs"

type FetchArticleContentDeps = NonNullable<Parameters<typeof fetchArticleContent>[1]>
type UrlCacheModule = Awaited<ReturnType<NonNullable<FetchArticleContentDeps["loadUrlCacheModule"]>>>

function urlCacheModule(module: UrlCacheModule): UrlCacheModule {
	return module
}

function runScriptWithInput(input: Record<string, unknown>): Promise<{ code: number | null; stdout: string; stderr: string }> {
	const scriptPath = fileURLToPath(new URL("../../../../scripts/fetch-article-content.mjs", import.meta.url))
	return new Promise((resolve, reject) => {
		const child = spawn(process.execPath, [scriptPath], {
			cwd: process.cwd(),
			stdio: ["pipe", "pipe", "pipe"],
		})
		let stdout = ""
		let stderr = ""
		const timer = setTimeout(() => {
			child.kill("SIGKILL")
			reject(new Error("fetch-article-content subprocess timed out"))
		}, 5000)
		child.stdout.setEncoding("utf8")
		child.stderr.setEncoding("utf8")
		child.stdout.on("data", (chunk) => { stdout += chunk })
		child.stderr.on("data", (chunk) => { stderr += chunk })
		child.on("error", (error) => {
			clearTimeout(timer)
			reject(error)
		})
		child.on("close", (code) => {
			clearTimeout(timer)
			resolve({ code, stdout, stderr })
		})
		child.stdin.end(JSON.stringify(input))
	})
}

describe("fetch-article-content script", () => {
	it("uses the global URL cache layer and returns compact metadata on a miss", async () => {
		const article = "# Cached article\n\nBody"
		const readUrl: UrlCacheModule["readUrl"] = vi.fn(async (_url, options) => {
			const fetched = await options.fetchMarkdown("https://example.com/article", {
				timeoutSeconds: options.timeoutSeconds,
				rawHtmlCapBytes: options.rawHtmlCapBytes,
			})
			expect(fetched.ok).toBe(true)
			return {
				url: "https://example.com/article",
				summary: "## Cached summary",
				content: article,
				createdAt: 1000,
				lastAccessed: 1000,
				cacheStatus: "miss" as const,
			}
		})
		const fetchUrlMarkdown: UrlCacheModule["fetchUrlMarkdown"] = vi.fn(async () => ({
			ok: true as const,
			url: "https://example.com/article",
			finalUrl: "https://example.com/article",
			title: "Fetched title",
			content: article,
			method: "http",
			attempts: [{ method: "http", ok: true, reason: "ok", htmlBytes: 23, truncated: false }],
		}))

		const output = await fetchArticleContent({
			url: "https://example.com/article",
			symbol: "EX",
			angle: "news",
		}, {
			loadUrlCacheModule: async () => urlCacheModule({ readUrl, fetchUrlMarkdown }),
		})

		expect(readUrl).toHaveBeenCalledTimes(1)
		expect(fetchUrlMarkdown).toHaveBeenCalledTimes(1)
		expect(output).toMatchObject({
			ok: true,
			cacheStatus: "miss",
			method: "http",
			summary: "## Cached summary",
			contentChars: article.length,
		})
		expect(output).not.toHaveProperty("markdown")
		expect(output).not.toHaveProperty("markdownPath")
		expect(output).not.toHaveProperty("rawHtmlPath")
	})

	it("does not refetch article content on a cache hit", async () => {
		const article = "# Existing article"
		const readUrl: UrlCacheModule["readUrl"] = vi.fn(async () => ({
			url: "https://example.com/cached",
			summary: "## Existing summary",
			content: article,
			createdAt: 1000,
			lastAccessed: 2000,
			cacheStatus: "hit" as const,
		}))
		const fetchUrlMarkdown: UrlCacheModule["fetchUrlMarkdown"] = vi.fn(async () => {
			throw new Error("fetchUrlMarkdown should not be called")
		})

		const output = await fetchArticleContent({
			url: "https://example.com/cached",
		}, {
			loadUrlCacheModule: async () => urlCacheModule({ readUrl, fetchUrlMarkdown }),
		})

		expect(fetchUrlMarkdown).not.toHaveBeenCalled()
		expect(output).toMatchObject({
			ok: true,
			cacheStatus: "hit",
			method: "cache",
			title: "Existing article",
			attempts: [],
			contentChars: article.length,
		})
		expect(output).not.toHaveProperty("markdown")
		expect(output).not.toHaveProperty("markdownPath")
	})

	it("falls back to the selected title on cache hits without a markdown heading", async () => {
		const article = "Existing article body without a heading."
		const readUrl: UrlCacheModule["readUrl"] = vi.fn(async () => ({
			url: "https://example.com/cached-no-heading",
			summary: "## Existing summary",
			content: article,
			createdAt: 1000,
			lastAccessed: 2000,
			cacheStatus: "hit" as const,
		}))

		const output = await fetchArticleContent({
			url: "https://example.com/cached-no-heading",
			title: "Search result title",
		}, {
			loadUrlCacheModule: async () => urlCacheModule({
				readUrl,
				fetchUrlMarkdown: vi.fn(async () => {
					throw new Error("fetchUrlMarkdown should not be called")
				}),
			}),
		})

		expect(output).toMatchObject({
			ok: true,
			cacheStatus: "hit",
			method: "cache",
			title: "Search result title",
			contentChars: article.length,
		})
		expect(output).not.toHaveProperty("markdown")
		expect(output).not.toHaveProperty("markdownPath")
	})

	it("keeps partial cached content metadata when cache summarization fails", async () => {
		const article = "# Fetched before summary failure"
		const cached = {
			url: "https://example.com/partial",
			summary: "",
			content: article,
			createdAt: 1000,
			lastAccessed: 1000,
		}

		const output = await fetchArticleContent({
			url: "https://example.com/partial",
		}, {
			loadUrlCacheModule: async () => urlCacheModule({
				readUrl: vi.fn(async () => {
					throw new Error("URL summary timed out after 300s")
				}),
				fetchUrlMarkdown: vi.fn(async () => {
					throw new Error("fetchUrlMarkdown should not be called")
				}),
				getUrlCacheEntry: () => cached,
			}),
		})

		expect(output).toMatchObject({
			ok: false,
			cacheStatus: "partial",
			reason: "URL summary timed out after 300s",
			contentChars: article.length,
		})
		expect(output).not.toHaveProperty("markdown")
		expect(output).not.toHaveProperty("markdownPath")
	})

	it("reports an error when cache work fails before content is stored", async () => {
		const output = await fetchArticleContent({
			url: "https://example.com/no-content",
		}, {
			loadUrlCacheModule: async () => urlCacheModule({
				readUrl: vi.fn(async () => {
					throw new Error("Could not read URL")
				}),
				fetchUrlMarkdown: vi.fn(async () => {
					throw new Error("fetchUrlMarkdown should not be called")
				}),
				getUrlCacheEntry: () => ({
					url: "https://example.com/no-content",
					summary: "",
					content: "",
					createdAt: 1000,
					lastAccessed: 1000,
				}),
			}),
		})

		expect(output).toMatchObject({
			ok: false,
			cacheStatus: "error",
			reason: "Could not read URL",
			contentChars: 0,
		})
		expect(output).not.toHaveProperty("markdown")
		expect(output).not.toHaveProperty("markdownPath")
	})

	it("can be imported when process.argv[1] is absent", async () => {
		const originalArgv = process.argv
		process.argv = [process.execPath]
		try {
			const moduleUrl = `${new URL("../../../../scripts/fetch-article-content.mjs", import.meta.url).href}?argv-undefined-${Date.now()}`
			await expect(import(/* @vite-ignore */ moduleUrl)).resolves.toBeTruthy()
		} finally {
			process.argv = originalArgv
		}
	})

	it("runs under plain node and reaches the URL cache module", async () => {
		const result = await runScriptWithInput({
			url: "http://127.0.0.1:9/",
			timeoutSeconds: 1,
		})

		expect(result.code).toBe(0)
		expect(result.stderr).toBe("")
		expect(result.stdout).not.toContain("ERR_UNSUPPORTED_DIR_IMPORT")
		expect(JSON.parse(result.stdout)).toMatchObject({
			ok: false,
			url: "http://127.0.0.1:9/",
			cacheStatus: "error",
		})
	})
})
