import { describe, expect, it } from "vitest"
import type { ToolCatalogItem } from "$lib/types/tools"
import { searchToolCatalog } from "./tool-search"

const tools: ToolCatalogItem[] = [
	{ name: "event_query", description: "Find calendar events", category: "Events", source: "builtin" },
	{ name: "email_search", description: "Search email messages", category: "Email", source: "builtin" },
	{ name: "email_send", description: "Send an email message", category: "Email", source: "builtin" },
	{
		name: "mcp__browser__openPage",
		description: "Open a web page",
		category: "MCP",
		source: "mcp",
		serverName: "browser",
	},
]

describe("tool search", () => {
	it("ranks a natural capability query and loads only the requested number of matches", () => {
		expect(searchToolCatalog(tools, "please search my emails", 1).map((tool) => tool.name)).toEqual([
			"email_search",
		])
		expect(searchToolCatalog(tools, "calendar events").map((tool) => tool.name)).toEqual(["event_query"])
		expect(searchToolCatalog(tools, "open page", 1).map((tool) => tool.name)).toEqual(["mcp__browser__openPage"])
	})
	it("matches tool and server names and returns nothing for unrelated capabilities", () => {
		expect(searchToolCatalog(tools, "email_send", 1)[0].name).toBe("email_send")
		expect(searchToolCatalog(tools, "browser")[0].name).toBe("mcp__browser__openPage")
		expect(searchToolCatalog(tools, "quantum teleportation")).toEqual([])
	})
	it("keeps exact identifiers intact, including multiple names and missing tools", () => {
		const misleading = { ...tools[0], name: "calendar_send", description: "Send calendar events" }
		expect(searchToolCatalog([...tools, misleading], "email_send").map((tool) => tool.name)).toEqual(["email_send"])
		expect(searchToolCatalog(tools, "email_send email_search").map((tool) => tool.name)).toEqual([
			"email_search",
			"email_send",
		])
		expect(searchToolCatalog(tools, "run_shell")).toEqual([])
		expect(searchToolCatalog(tools, "read_tool_result page saved results")).toEqual([])
	})

	it("requires capability keywords together rather than filling results with partial matches", () => {
		expect(searchToolCatalog(tools, "search calendar")).toEqual([])
		expect(searchToolCatalog(tools, "email messages").map((tool) => tool.name)).toEqual([
			"email_search",
			"email_send",
		])
		expect(searchToolCatalog(tools, "search quantum")).toEqual([])
	})
	it("handles punctuation and FTS operators as search text", () => {
		expect(searchToolCatalog(tools, 'calendar " OR * - ( )')[0].name).toBe("event_query")
		expect(searchToolCatalog(tools, '" * ()')).toEqual([])
	})
	it("matches accented non-English catalogue text", () => {
		const item = { ...tools[0], description: "Ελληνικό ημερολόγιο" }
		expect(searchToolCatalog([item], "ημερολογιο")).toEqual([item])
	})
	it("bounds queries and result counts", () => {
		expect(() => searchToolCatalog(tools, " ")).toThrow("query")
		expect(() => searchToolCatalog(tools, "a".repeat(2049))).toThrow("query")
		for (const limit of [0, 11, 1.5]) expect(() => searchToolCatalog(tools, "email", limit)).toThrow("limit")
	})
})
