import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it, vi } from "vitest"
import { llmString } from "../llm/strings"
import { __mcpTestHooks, callMCPTool, connectAllMCPServers, toOpenAITools, type MCPClientHandle } from "./mcp"

const sdkMocks = vi.hoisted(() => ({
	connectedTransports: [] as unknown[],
	streamableTransports: [] as { url: URL; opts: unknown }[],
	tools: [{ name: "get_records", inputSchema: { type: "object", properties: {} } }],
	failConnect: false,
}))

vi.mock("@modelcontextprotocol/sdk/client/index.js", () => ({
	Client: class {
		connect(transport: unknown) {
			if (sdkMocks.failConnect) return Promise.reject(new Error("connect failed"))
			sdkMocks.connectedTransports.push(transport)
			return Promise.resolve()
		}
		listTools() {
			return Promise.resolve({ tools: sdkMocks.tools })
		}
		callTool() {
			return Promise.resolve({ content: [{ type: "text", text: "ok" }] })
		}
		close() {
			return Promise.resolve()
		}
	},
}))

vi.mock("@modelcontextprotocol/sdk/client/stdio.js", () => ({
	StdioClientTransport: class {
		constructor(public readonly opts: unknown) {}
	},
}))

vi.mock("@modelcontextprotocol/sdk/client/streamableHttp.js", () => ({
	StreamableHTTPClientTransport: class {
		constructor(
			public readonly url: URL,
			public readonly opts: unknown,
		) {
			sdkMocks.streamableTransports.push({ url, opts })
		}
	},
}))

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
	delete process.env.BUDGETBAKERS_MCP_TOKEN
	__mcpTestHooks.resetDotenvCache()
	sdkMocks.connectedTransports.length = 0
	sdkMocks.streamableTransports.length = 0
	sdkMocks.failConnect = false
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

	it("namespaces duplicate MCP tool names by server", async () => {
		const firstCall = vi.fn(() =>
			Promise.resolve({
				content: [{ type: "text", text: "first" }],
			}),
		)
		const secondCall = vi.fn(() =>
			Promise.resolve({
				content: [{ type: "text", text: "second" }],
			}),
		)
		const handles: MCPClientHandle[] = [
			{
				name: "corpora-kke",
				transport: "stdio",
				client: { callTool: firstCall } as unknown as MCPClientHandle["client"],
				tools: [{ name: "search", inputSchema: {} }],
			},
			{
				name: "corpora-902",
				transport: "stdio",
				client: { callTool: secondCall } as unknown as MCPClientHandle["client"],
				tools: [{ name: "search", inputSchema: {} }],
			},
		]

		const tools = toOpenAITools(handles)
		expect(tools.map((tool) => (tool.type === "function" ? tool.function.name : ""))).toEqual([
			"corpora-kke__search",
			"corpora-902__search",
		])
		await expect(callMCPTool(handles, "corpora-902__search", { query: "lignite" })).resolves.toBe("second")
		expect(firstCall).not.toHaveBeenCalled()
		expect(secondCall).toHaveBeenCalledWith({ name: "search", arguments: { query: "lignite" } })
	})
})

describe("HTTP MCP transport", () => {
	it("connects remote HTTP MCP servers through the SDK with resolved headers", async () => {
		process.env.BUDGETBAKERS_MCP_TOKEN = "wallet-token"

		const handles = await connectAllMCPServers([
			{
				name: "wallet",
				transport: "http",
				url: "https://mcp.wallet.budgetbakers.com",
				headers: { Authorization: "Bearer ${BUDGETBAKERS_MCP_TOKEN}" },
			},
		])

		expect(handles).toHaveLength(1)
		expect(handles[0].transport).toBe("http")
		expect(sdkMocks.streamableTransports[0].url.toString()).toBe("https://mcp.wallet.budgetbakers.com/")
		expect(sdkMocks.streamableTransports[0].opts).toMatchObject({
			requestInit: { headers: { Authorization: "Bearer wallet-token" } },
		})
	})

	it("returns structured MCP content as JSON when the server sends no text blocks", async () => {
		const result = await callMCPTool(
			[
				{
					name: "wallet",
					transport: "http",
					client: {
						callTool: vi.fn(() =>
							Promise.resolve({
								content: [],
								structuredContent: {
									total: 3,
									accounts: [{ name: "Cash", currencyCode: "EUR" }],
								},
							}),
						),
					} as unknown as MCPClientHandle["client"],
					tools: [{ name: "get_accounts", inputSchema: {} }],
				},
			],
			"get_accounts",
			{ limit: 20 },
		)

		expect(JSON.parse(result)).toEqual({
			total: 3,
			accounts: [{ name: "Cash", currencyCode: "EUR" }],
		})
	})

	it("resolves MCP header placeholders from the repo .env file", () => {
		const originalCwd = process.cwd()
		const dir = mkdtempSync(join(tmpdir(), "clara-mcp-env-"))
		try {
			process.chdir(dir)
			writeFileSync(join(dir, ".env"), "BUDGETBAKERS_MCP_TOKEN=from-dotenv\n", "utf-8")
			__mcpTestHooks.resetDotenvCache()

			expect(__mcpTestHooks.resolvedHeaders({ Authorization: "Bearer ${BUDGETBAKERS_MCP_TOKEN}" })).toEqual({
				Authorization: "Bearer from-dotenv",
			})
		} finally {
			process.chdir(originalCwd)
			rmSync(dir, { recursive: true, force: true })
		}
	})

	it("fails clearly when MCP header placeholders are unset", () => {
		expect(() => __mcpTestHooks.resolvedHeaders({ Authorization: "Bearer ${MISSING_MCP_TOKEN}" })).toThrow(
			/MISSING_MCP_TOKEN/,
		)
	})

	it("keeps the legacy HTTP adapter path header-aware", async () => {
		const fetchMock = vi.fn((url: URL | string, _init?: RequestInit) => {
			const path = new URL(url.toString()).pathname
			if (path === "/call") {
				return Promise.resolve(
					new Response(JSON.stringify({ content: [{ type: "text", text: "adapter ok" }] }), {
						headers: { "content-type": "application/json" },
					}),
				)
			}
			return Promise.reject(new Error(`unexpected URL: ${url.toString()}`))
		})
		vi.stubGlobal("fetch", fetchMock)

		const result = await callMCPTool(
			[
				{
					name: "adapter",
					transport: "http-adapter",
					url: "http://adapter.test",
					headers: { Authorization: "Bearer adapter-token" },
					tools: [{ name: "adapter_tool", inputSchema: {} }],
				},
			],
			"adapter_tool",
			{ id: 7 },
		)

		expect(result).toBe("adapter ok")
		expect(fetchMock).toHaveBeenCalledWith(
			new URL("http://adapter.test/call"),
			expect.objectContaining({
				method: "POST",
				headers: { Authorization: "Bearer adapter-token", "content-type": "application/json" },
			}),
		)
	})

	it("falls back to the legacy HTTP adapter for headerless HTTP configs", async () => {
		const fetchMock = vi.fn((url: URL | string) => {
			const parsed = new URL(url.toString())
			if (parsed.pathname === "/tools") {
				return Promise.resolve(
					new Response(JSON.stringify({ tools: [{ name: "legacy_tool", inputSchema: {} }] }), {
						headers: { "content-type": "application/json" },
					}),
				)
			}
			return Promise.reject(new Error(`unexpected URL: ${url.toString()}`))
		})
		vi.stubGlobal("fetch", fetchMock)
		sdkMocks.failConnect = true

		const handles = await connectAllMCPServers([
			{ name: "legacy", transport: "http", url: "http://127.0.0.1:8892" },
		])

		expect(handles[0]).toMatchObject({
			name: "legacy",
			transport: "http-adapter",
			url: "http://127.0.0.1:8892",
			tools: [{ name: "legacy_tool", inputSchema: {} }],
		})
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
