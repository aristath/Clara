import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it, vi } from "vitest"
import { llmString } from "../llm/strings"
import { toolResultToText } from "../tools/types"
import { saveAssetBuffer } from "../chat/assets"

vi.mock("../chat/assets", async (original) => ({
	...(await original<typeof import("../chat/assets")>()),
	saveAssetBuffer: vi.fn(),
}))
import {
	__mcpTestHooks,
	callMCPTool,
	callMCPToolByRawName,
	canonicalMcpToolName,
	connectAllMCPServers,
	getMcpToolCatalog,
	toOpenAITools,
	type MCPClientHandle,
} from "./mcp"

const sdkMocks = vi.hoisted(() => ({
	connectedTransports: [] as unknown[],
	streamableTransports: [] as { url: URL; opts: unknown }[],
	tools: [{ name: "get_records", inputSchema: { type: "object", properties: {} } }] as {
		name: string
		description?: string
		inputSchema: { type: string; properties: Record<string, unknown> }
	}[],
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
	vi.mocked(saveAssetBuffer).mockReset()
	vi.unstubAllGlobals()
	delete process.env.BUDGETBAKERS_MCP_TOKEN
	__mcpTestHooks.resetDotenvCache()
	sdkMocks.connectedTransports.length = 0
	sdkMocks.streamableTransports.length = 0
	sdkMocks.failConnect = false
	sdkMocks.tools = [{ name: "get_records", inputSchema: { type: "object", properties: {} } }]
})

describe("MCP OpenAI tool conversion", () => {
	it.each(["stdio", "http-adapter"] as const)(
		"preserves %s image output as a saved vision attachment without base64 text",
		async (transport) => {
			const data = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/l1sAAAAASUVORK5CYII="
			const payload = {
				content: [
					{ type: "text", text: "Screenshot captured" },
					{ type: "image", mimeType: "image/png", data },
				],
			}
			vi.mocked(saveAssetBuffer).mockResolvedValue({
				id: "screenshot",
				mimeType: "image/png",
				filename: "screen.png",
			} as Awaited<ReturnType<typeof saveAssetBuffer>>)
			vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(JSON.stringify(payload))))
			const result = await callMCPToolByRawName(
				{
					name: "firefox",
					transport,
					url: "http://adapter.test",
					client: { callTool: vi.fn().mockResolvedValue(payload) } as unknown as MCPClientHandle["client"],
					tools: [{ name: "screenshot_page", inputSchema: {} }],
				},
				"screenshot_page",
				{},
			)
			expect(result).toMatchObject({
				ok: true,
				text: "Screenshot captured",
				attachments: [{ assetId: "screenshot" }],
			})
			expect(toolResultToText(result)).not.toContain(data)
		},
	)
	it("normalizes arguments before dispatch to SDK and HTTP adapter tools", async () => {
		const inputSchema = {
			type: "object",
			properties: {
				limit: { type: "integer" },
				enabled: { type: "boolean" },
				steps: { type: "array", items: { type: "object", properties: { timeout: { type: "number" } } } },
				metadata: { type: "object" },
			},
		}
		const args = { limit: "10", enabled: "False", steps: '[{"timeout":"0.5"}]', metadata: { id: "007" } }
		const normalized = { limit: 10, enabled: false, steps: [{ timeout: 0.5 }], metadata: { id: "007" } }
		const callTool = vi.fn(() => Promise.resolve({ content: [{ type: "text", text: "ok" }] }))
		const handle: MCPClientHandle = {
			name: "test",
			client: { callTool } as unknown as MCPClientHandle["client"],
			tools: [{ name: "update", inputSchema }],
		}
		await callMCPTool([handle], "mcp__test__update", args)
		expect(callTool).toHaveBeenCalledExactlyOnceWith({ name: "update", arguments: normalized })
		const fetchMock = vi.fn(() =>
			Promise.resolve(new Response(JSON.stringify({ content: [{ type: "text", text: "ok" }] }))),
		)
		vi.stubGlobal("fetch", fetchMock)
		await callMCPToolByRawName({ ...handle, transport: "http-adapter", url: "http://adapter.test" }, "update", args)
		expect(fetchMock).toHaveBeenCalledWith(
			expect.any(URL),
			expect.objectContaining({ body: JSON.stringify({ name: "update", arguments: normalized }) }),
		)
		expect(args.enabled).toBe("False")
	})
	it("always gives MCP tools stable model-safe names", () => {
		expect(canonicalMcpToolName("search", "web_search")).toBe("mcp__search__web_search")
		const normalized = canonicalMcpToolName("Search service", "find/current.pages")
		expect(normalized).toMatch(/^mcp__Search_service__find_current_pages__[a-f0-9]{8}$/)
		expect(canonicalMcpToolName("very-long-server-name".repeat(4), "very-long-tool-name".repeat(4))).toMatch(
			/^mcp__[A-Za-z0-9_-]+__[a-f0-9]{8}$/,
		)
		expect(canonicalMcpToolName("very-long-server-name".repeat(4), "very-long-tool-name".repeat(4))).toHaveLength(
			64,
		)
	})

	it("adds deterministic hashes when clean server and tool names would collide", async () => {
		const firstCall = vi.fn(() => Promise.resolve({ content: [{ type: "text", text: "first" }] }))
		const secondCall = vi.fn(() => Promise.resolve({ content: [{ type: "text", text: "second" }] }))
		const handles: MCPClientHandle[] = [
			{
				name: "a",
				transport: "stdio",
				client: { callTool: firstCall } as unknown as MCPClientHandle["client"],
				tools: [{ name: "b__c", inputSchema: {} }],
			},
			{
				name: "a__b",
				transport: "stdio",
				client: { callTool: secondCall } as unknown as MCPClientHandle["client"],
				tools: [{ name: "c", inputSchema: {} }],
			},
		]
		const exposed = toOpenAITools(handles).flatMap((tool) => (tool.type === "function" ? [tool.function.name] : []))

		expect(canonicalMcpToolName("a", "b__c")).toBe(canonicalMcpToolName("a", "b__c", true))
		expect(canonicalMcpToolName("a__b", "c")).toBe(canonicalMcpToolName("a__b", "c", true))
		expect(new Set(exposed).size).toBe(2)
		expect(exposed).toEqual([canonicalMcpToolName("a", "b__c", true), canonicalMcpToolName("a__b", "c", true)])
		await expect(callMCPTool(handles, exposed[1], {})).resolves.toBe("second")
		expect(firstCall).not.toHaveBeenCalled()
		expect(secondCall).toHaveBeenCalledWith({ name: "c", arguments: {} })
	})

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
		expect(tool?.name).toBe("mcp__demo__external_search")
		expect(tool?.description).toBe(
			llmString("mcp_tools.default.description", {
				server_name: "demo",
				tool_name: "external_search",
			}),
		)
		expect(JSON.stringify(tool?.parameters)).not.toContain("External")
	})

	it("always namespaces MCP tools by server and accepts no raw-name execution alias", async () => {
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
			"mcp__corpora-kke__search",
			"mcp__corpora-902__search",
		])
		expect(getMcpToolCatalog(handles).map((tool) => [tool.serverName, tool.name])).toEqual([
			["corpora-kke", "mcp__corpora-kke__search"],
			["corpora-902", "mcp__corpora-902__search"],
		])
		await expect(callMCPTool(handles, "mcp__corpora-902__search", { query: "lignite" })).resolves.toBe("second")
		expect(firstCall).not.toHaveBeenCalled()
		expect(secondCall).toHaveBeenCalledWith({ name: "search", arguments: { query: "lignite" } })

		await expect(callMCPTool(handles, "search", { query: "legacy" })).resolves.toContain("not found")
	})
})

describe("HTTP MCP transport", () => {
	it("retains MCP descriptions for compact capability discovery", async () => {
		sdkMocks.tools = [
			{
				name: "get_records",
				description: "Read account records without changing them.",
				inputSchema: { type: "object", properties: {} },
			},
		]

		const handles = await connectAllMCPServers([
			{ name: "records", transport: "http", url: "https://records.example/mcp" },
		])

		expect(handles[0].tools[0].description).toBe("Read account records without changing them.")
		expect(getMcpToolCatalog(handles)[0].description).toBe("Read account records without changing them.")
	})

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
			"mcp__wallet__get_accounts",
			{ limit: 20 },
		)

		expect(JSON.parse(toolResultToText(result))).toEqual({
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
			"mcp__adapter__adapter_tool",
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

		const result = await callMCPTool(
			[mcpHandle("429 Too Many Requests", true)],
			"mcp__searxng__searxng_web_search",
			{
				query: "raspberry pi embeddings",
				limit: 3,
			},
		)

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

		const result = await callMCPTool(
			[throwingMcpHandle(error, markUnhealthy)],
			"mcp__searxng__searxng_web_search",
			{
				query: "BYD long term strategy",
				limit: 3,
			},
		)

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
			"mcp__searxng__searxng_web_search",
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
