import { beforeEach, describe, expect, it, vi } from "vitest"
import { llmString } from "../llm/strings"
import { toolResultToText } from "../tools/types"
import { runWithUserContext } from "../core/users"
import { saveAssetBuffer } from "../chat/assets"
import {
	callMCPTool,
	callMCPToolByRawName,
	canonicalMcpToolName,
	getMcpToolCatalog,
	getResolvedMcpTools,
	toOpenAITools,
	type MCPClientHandle,
} from "./mcp"

const native = vi.hoisted(() => vi.fn())
const settings = vi.hoisted(() => vi.fn(() => ({ browserSearchBaseUrl: "http://browser-search.test:8891" })))
vi.mock("./mcp-engine", () => ({ mcpQueryAsync: native }))
vi.mock("../core/settings", () => ({ loadDeviceSettings: settings }))
vi.mock("../chat/assets", async (original) => ({
	...(await original<typeof import("../chat/assets")>()),
	saveAssetBuffer: vi.fn(),
}))

function handle(name = "test", tool = "search", inputSchema: unknown = {}): MCPClientHandle {
	return { name, generation: name, tools: [{ name: tool, inputSchema }] }
}
beforeEach(() => {
	native.mockReset().mockResolvedValue({ text: "ok", isError: false, images: [] })
	settings.mockClear()
	vi.mocked(saveAssetBuffer).mockReset()
})

describe("MCP Core integration", () => {
	it("defaults sōngyā queries to the current user and allows every explicit user selector", async () => {
		const server = handle("songya", "search_memory", {
			type: "object",
			properties: { user: { type: "string" }, text: { type: "string" } },
		})
		const input = { text: "coffee" }
		await Promise.all([
			runWithUserContext("user-1", () => callMCPToolByRawName(server, "search_memory", input)),
			runWithUserContext("user-2", () => callMCPToolByRawName(server, "search_memory", input)),
		])
		for (const user of ["user-1", "user-2"]) {
			expect(native).toHaveBeenCalledWith(
				"call",
				{ generation: "songya", name: "search_memory", args: { text: "coffee", user } },
				undefined,
			)
		}
		expect(input).toEqual({ text: "coffee" })
		for (const user of ["all", "other-user"]) {
			await runWithUserContext("user-1", () => callMCPToolByRawName(server, "search_memory", { user }))
			expect(native).toHaveBeenLastCalledWith(
				"call",
				{ generation: "songya", name: "search_memory", args: { user } },
				undefined,
			)
		}
	})
	it("keeps shared records userless and forwards invocation identity outside model arguments", async () => {
		const server = handle("songya", "save_entity", { type: "object", properties: { name: { type: "string" } } })
		await runWithUserContext("user-1", () =>
			callMCPTool([server], "mcp__songya__save_entity", { name: "John" }, undefined, "run:call"),
		)
		expect(native).toHaveBeenLastCalledWith(
			"call",
			{ generation: "songya", name: "save_entity", args: { name: "John" }, callKey: "run:call" },
			undefined,
		)
		const source = handle("songya", "read_memory", { type: "object", properties: { id: { type: "string" } } })
		await runWithUserContext("user-1", () => callMCPToolByRawName(source, "read_memory", { id: "another-users-id" }))
		expect(native).toHaveBeenLastCalledWith(
			"call",
			{ generation: "songya", name: "read_memory", args: { id: "another-users-id" } },
			undefined,
		)
	})
	it("normalizes arguments once without mutating the input", async () => {
		const schema = {
			type: "object",
			properties: {
				limit: { type: "integer" },
				enabled: { type: "boolean" },
				steps: { type: "array", items: { type: "object", properties: { timeout: { type: "number" } } } },
				metadata: { type: "object" },
			},
		}
		const args = { limit: "10", enabled: "False", steps: '[{"timeout":"0.5"}]', metadata: { id: "007" } }
		await callMCPTool([handle("test", "update", schema)], "mcp__test__update", args)
		expect(native).toHaveBeenCalledExactlyOnceWith(
			"call",
			{
				generation: "test",
				name: "update",
				args: { limit: 10, enabled: false, steps: [{ timeout: 0.5 }], metadata: { id: "007" } },
			},
			undefined,
		)
		expect(args.enabled).toBe("False")
	})
	it("uses stable model-safe names and unambiguous routing", async () => {
		expect(canonicalMcpToolName("search", "web_search")).toBe("mcp__search__web_search")
		expect(canonicalMcpToolName("Search service", "find/current.pages")).toMatch(
			/^mcp__Search_service__find_current_pages__[a-f0-9]{8}$/,
		)
		expect(canonicalMcpToolName("very-long-server-name".repeat(4), "very-long-tool-name".repeat(4))).toHaveLength(
			64,
		)
		const handles = [handle("a", "b__c"), handle("a__b", "c")]
		const exposed = toOpenAITools(handles).flatMap((tool) => (tool.type === "function" ? [tool.function.name] : []))
		expect(new Set(exposed).size).toBe(2)
		expect(exposed).toEqual(handles.map((h) => canonicalMcpToolName(h.name, h.tools[0].name, true)))
		await callMCPTool(handles, exposed[1], {})
		expect(native).toHaveBeenCalledWith("call", { generation: "a__b", name: "c", args: {} }, undefined)
	})
	it("preserves the exact live handle when exposing native MCP bindings", () => {
		const first = handle("duplicate"),
			second = handle("duplicate")
		const bindings = getResolvedMcpTools([first, second])
		expect(bindings[0].handle).toBe(first)
		expect(bindings[1].handle).toBe(second)
		expect(bindings[0].name).toBe(bindings[1].name)
	})
	it("preserves provider guidance in model descriptions and parameter schemas", () => {
		const h = handle("demo", "external_search", {
			type: "object",
			description: "External schema prose.",
			properties: { query: { type: "string", description: "External parameter prose." } },
		})
		h.tools[0].description = " Read account records\n without changing them. "
		const tool = toOpenAITools([h])[0]
		if (tool.type !== "function") throw new Error("Expected function tool")
		expect(tool.function.description).toBe("Read account records\n without changing them.")
		expect(tool.function.parameters).toEqual(h.tools[0].inputSchema)
		expect(getMcpToolCatalog([h])[0].description).toBe("Read account records without changing them.")
	})
	it("namespaces equal child names and rejects raw-name aliases", async () => {
		const handles = [handle("corpora-kke"), handle("corpora-902")]
		expect(getMcpToolCatalog(handles).map((t) => [t.serverName, t.name])).toEqual([
			["corpora-kke", "mcp__corpora-kke__search"],
			["corpora-902", "mcp__corpora-902__search"],
		])
		await callMCPTool(handles, "mcp__corpora-902__search", { query: "lignite" })
		expect(native).toHaveBeenCalledExactlyOnceWith(
			"call",
			{ generation: "corpora-902", name: "search", args: { query: "lignite" } },
			undefined,
		)
		await expect(callMCPTool(handles, "search", {})).resolves.toContain("not found")
		expect(native).toHaveBeenCalledTimes(1)
	})
	it("publishes native image results with provenance and without base64 text", async () => {
		const data = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/l1sAAAAASUVORK5CYII="
		native.mockResolvedValue({ text: "Screenshot captured", isError: false, images: [data] })
		vi.mocked(saveAssetBuffer).mockResolvedValue({ id: "screenshot" } as Awaited<
			ReturnType<typeof saveAssetBuffer>
		>)
		const result = await callMCPToolByRawName(handle("firefox", "screenshot_page"), "screenshot_page", {})
		expect(result).toEqual({
			ok: true,
			text: "Screenshot captured",
			attachments: [{ assetId: "screenshot", alt: "Image from mcp__firefox__screenshot_page" }],
		})
		expect(toolResultToText(result)).not.toContain(data)
		expect(saveAssetBuffer).toHaveBeenCalledWith(
			Buffer.from(data, "base64"),
			expect.objectContaining({
				mimeType: "image/png",
				source: "tool",
				provenance: { tool: "mcp__firefox__screenshot_page" },
			}),
		)
	})
	it("loads browser-search settings only when the native owner selects fallback", async () => {
		await callMCPToolByRawName(handle(), "search", {})
		expect(settings).not.toHaveBeenCalled()
		native
			.mockResolvedValueOnce({ text: "", isError: false, images: [], fallback: "429 rate limit" })
			.mockResolvedValueOnce({ text: "Browser result", isError: false, images: [] })
		await expect(
			callMCPToolByRawName(handle("searxng", "searxng_web_search"), "searxng_web_search", { query: "coffee" }),
		).resolves.toBe("Browser result")
		expect(native).toHaveBeenLastCalledWith(
			"search",
			{ args: { query: "coffee" }, cause: "429 rate limit", baseURL: "http://browser-search.test:8891" },
			undefined,
		)
		expect(settings).toHaveBeenCalledTimes(1)
	})
	it("keeps errors and timeouts visible and forwards caller cancellation", async () => {
		native.mockResolvedValueOnce({ text: "Controlled failure", isError: true, images: [] })
		await expect(callMCPToolByRawName(handle(), "search", {})).rejects.toThrow("Controlled failure")
		native.mockRejectedValueOnce(Object.assign(new Error("deadline exceeded"), { timeout: true }))
		await expect(callMCPToolByRawName(handle(), "search", {})).rejects.toThrow(
			llmString("tool_results.mcp.timeout", { tool_name: "mcp__test__search", seconds: 60 }),
		)
		const controller = new AbortController()
		await callMCPToolByRawName(handle(), "search", {}, undefined, controller.signal)
		expect(native).toHaveBeenLastCalledWith("call", expect.anything(), controller.signal)
		controller.abort()
		native.mockClear()
		await expect(callMCPToolByRawName(handle(), "search", {}, undefined, controller.signal)).rejects.toThrow()
		expect(native).not.toHaveBeenCalled()
	})
})
