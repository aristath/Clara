import { spawn } from "node:child_process"
import { mkdtempSync, rmSync } from "node:fs"
import { readFile } from "node:fs/promises"
import { homedir } from "node:os"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { describe, expect, it, vi } from "vitest"
import { DEFAULT_ARTIFACT_ROOT, fetchArticleContent, resolveArtifactRoot } from "../../../../scripts/fetch-article-content.mjs"

type FetchArticleContentDeps = NonNullable<Parameters<typeof fetchArticleContent>[1]>
type UrlCacheModule = Awaited<ReturnType<NonNullable<FetchArticleContentDeps["loadUrlCacheModule"]>>>

function urlCacheModule(module: UrlCacheModule): UrlCacheModule {
	return module
}

function expectedDefaultUserId(): string {
	return String(process.env.ASSISTANT_USER_ID || process.env.ASSISTANT_DEFAULT_USER || "user-1")
		.trim()
		.toLowerCase()
		.replace(/[^a-z0-9_-]+/g, "-")
		.replace(/^-+|-+$/g, "") || "user"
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
	it("defaults artifacts under the active user's scratchpad", () => {
		expect(DEFAULT_ARTIFACT_ROOT).toBe(join(
			homedir(),
			".assistant",
			"users",
			expectedDefaultUserId(),
			"scratchpad",
			"tasks",
			"securities-fetch-article-content",
		))
		expect(resolveArtifactRoot({})).toBe(DEFAULT_ARTIFACT_ROOT)
	})

	it("allows callers to override the artifact root", () => {
		const originalCwd = process.cwd()
		const dir = mkdtempSync(join(tmpdir(), "assistant-fetch-article-"))
		try {
			process.chdir(dir)
			expect(resolveArtifactRoot({ artifactRoot: "scratchpad/custom/articles" })).toBe(join(dir, "scratchpad", "custom", "articles"))
		} finally {
			process.chdir(originalCwd)
			rmSync(dir, { recursive: true, force: true })
		}
	})

	it("uses the global URL cache layer and records raw fetch artifacts on a miss", async () => {
		const dir = mkdtempSync(join(tmpdir(), "assistant-fetch-article-"))
		const readUrl: UrlCacheModule["readUrl"] = vi.fn(async (_url, options) => {
			const fetched = await options.fetchMarkdown("https://example.com/article", {
				timeoutSeconds: options.timeoutSeconds,
				rawHtmlCapBytes: options.rawHtmlCapBytes,
			})
			expect(fetched.ok).toBe(true)
			return {
				url: "https://example.com/article",
				summary: "## Cached summary",
				content: "# Cached article\n\nBody",
				createdAt: 1000,
				lastAccessed: 1000,
				cacheStatus: "miss" as const,
			}
		})
		const fetchUrlMarkdown: UrlCacheModule["fetchUrlMarkdown"] = vi.fn(async (_url, options) => {
			await options.onHtml?.({
				method: "http",
				html: "<article>Body</article>",
				truncated: false,
				statusCode: 200,
				contentType: "text/html",
				finalUrl: "https://example.com/article",
				ok: true,
			})
			return {
				ok: true as const,
				url: "https://example.com/article",
				finalUrl: "https://example.com/article",
				title: "Fetched title",
				content: "# Cached article\n\nBody",
				method: "http",
				attempts: [{ method: "http", ok: true, reason: "ok", htmlBytes: 23, truncated: false }],
			}
		})

		try {
			const output = await fetchArticleContent({
				url: "https://example.com/article",
				symbol: "EX",
				angle: "news",
				artifactRoot: dir,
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
				markdown: "# Cached article\n\nBody",
			})
			const paths = output as { markdownPath: string; rawHtmlPath: string }
			expect(await readFile(paths.markdownPath, "utf8")).toBe("# Cached article\n\nBody")
			expect(await readFile(paths.rawHtmlPath, "utf8")).toBe("<article>Body</article>")
		} finally {
			rmSync(dir, { recursive: true, force: true })
		}
	})

	it("does not refetch article content on a cache hit", async () => {
		const dir = mkdtempSync(join(tmpdir(), "assistant-fetch-article-"))
		const readUrl: UrlCacheModule["readUrl"] = vi.fn(async () => ({
			url: "https://example.com/cached",
			summary: "## Existing summary",
			content: "# Existing article",
			createdAt: 1000,
			lastAccessed: 2000,
			cacheStatus: "hit" as const,
		}))
		const fetchUrlMarkdown: UrlCacheModule["fetchUrlMarkdown"] = vi.fn(async () => {
			throw new Error("fetchUrlMarkdown should not be called")
		})

		try {
			const output = await fetchArticleContent({
				url: "https://example.com/cached",
				artifactRoot: dir,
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
				markdown: "# Existing article",
			})
		} finally {
			rmSync(dir, { recursive: true, force: true })
		}
	})

	it("falls back to the selected title on cache hits without a markdown heading", async () => {
		const dir = mkdtempSync(join(tmpdir(), "assistant-fetch-article-"))
		const readUrl: UrlCacheModule["readUrl"] = vi.fn(async () => ({
			url: "https://example.com/cached-no-heading",
			summary: "## Existing summary",
			content: "Existing article body without a heading.",
			createdAt: 1000,
			lastAccessed: 2000,
			cacheStatus: "hit" as const,
		}))

		try {
			const output = await fetchArticleContent({
				url: "https://example.com/cached-no-heading",
				title: "Search result title",
				artifactRoot: dir,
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
				markdown: "Existing article body without a heading.",
			})
		} finally {
			rmSync(dir, { recursive: true, force: true })
		}
	})

	it("keeps partial cached content when cache summarization fails", async () => {
		const dir = mkdtempSync(join(tmpdir(), "assistant-fetch-article-"))
		const cached = {
			url: "https://example.com/partial",
			summary: "",
			content: "# Fetched before summary failure",
			createdAt: 1000,
			lastAccessed: 1000,
			cacheStatus: "refreshed-summary" as const,
		}

		try {
			const output = await fetchArticleContent({
				url: "https://example.com/partial",
				artifactRoot: dir,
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
				markdown: "# Fetched before summary failure",
			})
			expect(await readFile(String(output.markdownPath), "utf8")).toBe("# Fetched before summary failure")
		} finally {
			rmSync(dir, { recursive: true, force: true })
		}
	})

	it("reports an error when cache work fails before content is stored", async () => {
		const dir = mkdtempSync(join(tmpdir(), "assistant-fetch-article-"))

		try {
			const output = await fetchArticleContent({
				url: "https://example.com/no-content",
				artifactRoot: dir,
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
						cacheStatus: "miss" as const,
					}),
				}),
			})

			expect(output).toMatchObject({
				ok: false,
				cacheStatus: "error",
				reason: "Could not read URL",
				markdown: "",
				markdownChars: 0,
			})
		} finally {
			rmSync(dir, { recursive: true, force: true })
		}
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
		const dir = mkdtempSync(join(tmpdir(), "assistant-fetch-article-cli-"))
		try {
			const result = await runScriptWithInput({
				url: "http://127.0.0.1:9/",
				artifactRoot: dir,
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
		} finally {
			rmSync(dir, { recursive: true, force: true })
		}
	})
})
