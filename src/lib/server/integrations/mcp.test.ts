import { describe, expect, it } from "vitest"
import { llmString } from "../llm/strings"
import { toOpenAITools, type MCPClientHandle } from "./mcp"

describe("MCP OpenAI tool conversion", () => {
	it("falls back to central tool description and preserves external schema descriptions", () => {
		const tools = toOpenAITools([{
			name: "demo",
			client: {} as MCPClientHandle["client"],
			tools: [{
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
			}],
		}])

		const first = tools[0]
		if (!first || first.type !== "function") throw new Error("expected function tool")
		const tool = first.function
		expect(tool?.description).toBe(llmString("mcp_tools.default.description", {
			server_name: "demo",
			tool_name: "external_search",
		}))
		// Parameter-level descriptions from the external MCP server pass through
		// unchanged when no llmString override exists. Function-level description
		// still uses the central fallback above.
		expect(JSON.stringify(tool?.parameters)).toContain("External parameter prose.")
		expect(JSON.stringify(tool?.parameters)).toContain("External schema prose.")
	})
})
