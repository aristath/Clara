import { createServer } from "node:http"
import { once } from "node:events"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { settingsMutation } from "../core/settings-engine"
import { testTool } from "./native-tool-test-support"
import type { ToolResult } from "./types"

const rawRequest = vi.fn<typeof fetch>()
let server: ReturnType<typeof createServer>
let baseURL = ""
const readUrlTool = testTool("read_url")

function expectToolResult(value: string | ToolResult): ToolResult {
	expect(typeof value).toBe("object")
	return value as ToolResult
}

describe("native read_url tool output", () => {
	beforeEach(async () => {
		rawRequest.mockReset()
		server = createServer((incoming, outgoing) => {
			void (async () => {
				let body = ""
				for await (const chunk of incoming) body += String(chunk)
				const response = await rawRequest(baseURL + incoming.url, {
					method: incoming.method,
					headers: { "Content-Type": incoming.headers["content-type"]! },
					body,
				})
				outgoing.writeHead(response.status, {
					"Content-Type": response.headers.get("Content-Type") ?? "application/json",
				})
				outgoing.end(await response.text())
			})().catch((error: unknown) => {
				outgoing.writeHead(500)
				outgoing.end(String(error))
			})
		})
		server.listen(0, "127.0.0.1")
		await once(server, "listening")
		baseURL = `http://127.0.0.1:${(server.address() as { port: number }).port}`
		await settingsMutation("save-device", { value: { urlSummarizerBaseUrl: baseURL } })
	})
	afterEach(async () => {
		server.closeAllConnections()
		await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())))
	})

	it("returns extracted content by default when no summary is available", async () => {
		rawRequest.mockResolvedValueOnce(
			Response.json({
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
			}),
		)

		const result = expectToolResult(await readUrlTool.execute({ url: "https://example.com/article" }))

		expect(rawRequest).toHaveBeenCalledExactlyOnceWith(baseURL + "/v1/articles/read", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ url: "https://example.com/article", refresh: false, includeContent: true }),
		})

		expect(result.text).toContain("## Content")
		expect(result.text).toContain("Useful content.")
	})

	it("keeps full content out of the default response when a summary is available", async () => {
		rawRequest.mockResolvedValueOnce(
			Response.json({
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
			}),
		)

		const result = expectToolResult(await readUrlTool.execute({ url: "https://example.com/article" }))

		expect(result.text).toContain("## Summary")
		expect(result.text).toContain("Concise summary.")
		expect(result.text).not.toContain("## Content")
		expect(result.text).not.toContain("Full content.")
	})

	it("includes full content on request even when a summary is available", async () => {
		rawRequest.mockResolvedValueOnce(
			Response.json({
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
			}),
		)

		const result = expectToolResult(
			await readUrlTool.execute({
				url: "https://example.com/article",
				include_content: true,
			}),
		)

		expect(result.text).toContain("## Summary")
		expect(result.text).toContain("## Content")
		expect(result.text).toContain("Full content.")
	})

	it("rejects non-string URL arguments", async () => {
		await expect(readUrlTool.execute({ url: { href: "https://example.com" } })).rejects.toThrow()
		expect(rawRequest).not.toHaveBeenCalled()
	})
})
