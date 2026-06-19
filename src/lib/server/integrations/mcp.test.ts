import { afterEach, describe, expect, it, vi } from "vitest"
import { llmString } from "../llm/strings"
import { callMCPTool, toOpenAITools, type MCPClientHandle } from "./mcp"

vi.mock("../core/settings", () => ({
	loadDeviceSettings: vi.fn(() => ({ browserSearchBaseUrl: "http://browser-search.test:8891" })),
}))

function mcpHandle(toolResult: string, isError = false): MCPClientHandle {
	return {
		name: "searxng",
		transport: "stdio",
		client: {
			callTool: vi.fn(() =>
				Promise.resolve({
					content: [{ type: "text", text: toolResult }],
					isError,
				}),
			),
		} as unknown as MCPClientHandle["client"],
		tools: [{ name: "searxng_web_search", inputSchema: {} }],
	}
}

function throwingMcpHandle(error: Error, markUnhealthy = vi.fn()): MCPClientHandle {
	return {
		name: "searxng",
		transport: "stdio",
		client: {
			callTool: vi.fn(() => Promise.reject(error)),
		} as unknown as MCPClientHandle["client"],
		markUnhealthy,
		tools: [{ name: "searxng_web_search", inputSchema: {} }],
	}
}

afterEach(() => {
	vi.unstubAllGlobals()
})

describe("MCP OpenAI tool conversion", () => {
	it("uses central editable text instead of exposing external MCP descriptions", () => {
		const tools = toOpenAITools([
			{
				name: "demo",
				transport: "stdio",
				client: {} as MCPClientHandle["client"],
				tools: [
					{
						name: "external_search",
						inputSchema: {
							type: "object",
							description: "External schema prose.",
							properties: {
								query: {
									type: "string",
									description: "External parameter prose.",
								},
							},
						},
					},
				],
			},
		])

		const first = tools[0]
		if (first?.type !== "function") throw new Error("expected function tool")
		const tool = first.function
		expect(tool?.description).toBe(
			llmString("mcp_tools.default.description", {
				server_name: "demo",
				tool_name: "external_search",
			}),
		)
		expect(JSON.stringify(tool?.parameters)).not.toContain("External")
	})
})

describe("SearXNG browser-search fallback", () => {
	it("calls the configured fallback service when SearXNG is blocked", async () => {
		const fallbackText = "Title: Result\nDescription: ok\nURL: https://example.com\nRelevance Score: 1.000"
		const fetchMock = vi.fn(() => Promise.resolve(new Response(fallbackText)))
		vi.stubGlobal("fetch", fetchMock)

		const result = await callMCPTool([mcpHandle("429 Too Many Requests", true)], "searxng_web_search", {
			query: "raspberry pi embeddings",
			limit: 3,
		})

		expect(result).toBe(fallbackText)
		expect(fetchMock).toHaveBeenCalledWith(
			new URL("http://browser-search.test:8891/search"),
			expect.objectContaining({
				method: "POST",
				body: JSON.stringify({ query: "raspberry pi embeddings", limit: 3 }),
			}),
		)
	})

	it("falls back and marks the MCP handle unhealthy when SearXNG throws", async () => {
		const fallbackText = "Title: Result\nDescription: ok\nURL: https://example.com\nRelevance Score: 1.000"
		const fetchMock = vi.fn(() => Promise.resolve(new Response(fallbackText)))
		const error = new Error("MCP error -32001: Request timed out")
		const markUnhealthy = vi.fn()
		vi.stubGlobal("fetch", fetchMock)

		const result = await callMCPTool([throwingMcpHandle(error, markUnhealthy)], "searxng_web_search", {
			query: "BYD long term strategy",
			limit: 3,
		})

		expect(result).toBe(fallbackText)
		expect(markUnhealthy).toHaveBeenCalledWith(error)
		expect(fetchMock).toHaveBeenCalledWith(
			new URL("http://browser-search.test:8891/search"),
			expect.objectContaining({
				method: "POST",
				body: JSON.stringify({ query: "BYD long term strategy", limit: 3 }),
			}),
		)
	})

	it("falls back when SearXNG reports no results for a normal query", async () => {
		const fallbackText = "Title: Result\nDescription: ok\nURL: https://example.com\nRelevance Score: 1.000"
		const fetchMock = vi.fn(() => Promise.resolve(new Response(fallbackText)))
		vi.stubGlobal("fetch", fetchMock)

		const result = await callMCPTool(
			[mcpHandle('No results found for "Example Company strategy". Try different search terms.')],
			"searxng_web_search",
			{
				query: "Example Company strategy",
				limit: 5,
			},
		)

		expect(result).toBe(fallbackText)
		expect(fetchMock).toHaveBeenCalledWith(
			new URL("http://browser-search.test:8891/search"),
			expect.objectContaining({
				method: "POST",
				body: JSON.stringify({ query: "Example Company strategy", limit: 5 }),
			}),
		)
	})
})
