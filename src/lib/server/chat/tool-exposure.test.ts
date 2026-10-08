import { toolResultToText } from "../tools/types"
import { describe, expect, it, vi } from "vitest"
import type OpenAI from "openai"
import type { MCPServerConfig } from "$lib/types/settings"
import type { MCPClientHandle } from "../integrations/mcp"
import type { MCPPoolLease, MCPServerState } from "../integrations/mcp-pool"
import { createRunToolExposure } from "./tool-exposure"

function names(tools: OpenAI.Chat.ChatCompletionTool[]): string[] {
	return tools.flatMap((tool) => (tool.type === "function" ? [tool.function.name] : []))
}

function lease(input: {
	handles?: MCPClientHandle[]
	states?: MCPServerState[]
	ensureConnected?: (name: string) => Promise<MCPClientHandle | null>
}): MCPPoolLease {
	return {
		handles: () => input.handles ?? [],
		states: () => input.states ?? [],
		ensureConnected: input.ensureConnected ?? (() => Promise.resolve(null)),
		release: () => Promise.resolve(),
	}
}

const searchServer: MCPServerConfig = {
	name: "search",
	title: "Search",
	description: "Search the public web",
	command: "server",
}

describe("run-scoped tool exposure", () => {
	it("starts with only the compact discovery interface and returns typed JSON groups", async () => {
		const exposure = createRunToolExposure({
			mcpLease: lease({
				handles: [
					{
						name: "search",
						tools: [
							{
								name: "web_search",
								description: "Search public pages",
								inputSchema: { type: "object", properties: {} },
							},
						],
					},
				],
				states: [{ name: "search", status: "available", lastAttemptAt: 123 }],
			}),
			mcpServers: [searchServer],
		})

		expect(names(exposure.visibleTools())).toEqual(["capability_groups", "capability_tools"])
		const result = JSON.parse(toolResultToText(await exposure.execute("capability_groups", {}))) as {
			groups: unknown[]
		}
		expect(result.groups).toEqual(
			expect.arrayContaining([
				expect.objectContaining({ id: "core:files", title: "Files", source: "core", status: "available" }),
				expect.objectContaining({
					id: "core:cooking",
					title: "Cooking",
					source: "core",
					status: "available",
				}),
				expect.objectContaining({
					id: "mcp:search",
					title: "Search",
					description: "Search the public web",
					source: "mcp",
					status: "available",
				}),
			]),
		)
	})

	it("reveals the complete local cooking capability as one core group", async () => {
		const exposure = createRunToolExposure({ mcpLease: lease({}), mcpServers: [] })
		const result = JSON.parse(
			toolResultToText(await exposure.execute("capability_tools", { parent: "core:cooking" })),
		) as {
			parent: string
			tools: { name: string }[]
		}

		expect(result.parent).toBe("core:cooking")
		expect(result.tools).toHaveLength(13)
		expect(result.tools.map((tool) => tool.name)).toContain("cooking_find_pairings")
		expect(names(exposure.visibleTools()).filter((name) => name.startsWith("cooking_"))).toHaveLength(13)
	})

	it("reveals all Himalaya operations through the email capability groups", async () => {
		const exposure = createRunToolExposure({ mcpLease: lease({}), mcpServers: [] })
		const result = JSON.parse(toolResultToText(await exposure.execute("capability_groups", {}))) as {
			groups: { id: string; title: string }[]
		}
		const emails = result.groups.filter((g) => g.title.startsWith("Email"))
		expect(emails.length).toBeGreaterThan(10)
		const tools = new Set<string>()
		for (const group of emails) {
			const children = JSON.parse(
				toolResultToText(await exposure.execute("capability_tools", { parent: group.id })),
			) as { tools: { name: string }[] }
			for (const child of children.tools) tools.add(child.name)
		}
		expect(tools.size).toBe(201)
		expect(tools).toContain("himalaya_gmail_settings_filters_create")
		expect(tools).toContain("himalaya_message_reply_all")
		expect(names(exposure.visibleTools()).filter((name) => name.startsWith("himalaya_"))).toHaveLength(201)
	})

	it("lists bounded child metadata and exposes every child in the selected parent", async () => {
		const handle: MCPClientHandle = {
			name: "search",
			tools: [
				{
					name: "web_search",
					description: ` Search   public\n pages ${"x".repeat(600)}`,
					inputSchema: { type: "object", properties: { query: { type: "string" } } },
				},
			],
		}
		const exposure = createRunToolExposure({
			mcpLease: lease({ handles: [handle], states: [{ name: "search", status: "available" }] }),
			mcpServers: [searchServer],
		})

		const children = JSON.parse(
			toolResultToText(await exposure.execute("capability_tools", { parent: "mcp:search" })),
		) as {
			tools: { name: string; description: string; descriptionSource: string }[]
		}
		expect(children.tools[0]).toMatchObject({
			name: "mcp__search__web_search",
			descriptionSource: "mcp",
		})
		expect(children.tools[0].description).not.toContain("\n")
		expect(children.tools[0].description.length).toBeLessThanOrEqual(500)

		expect(names(exposure.visibleTools())).toEqual([
			"capability_groups",
			"capability_tools",
			"mcp__search__web_search",
		])
		expect(
			names(
				createRunToolExposure({
					mcpLease: lease({ handles: [handle], states: [{ name: "search", status: "available" }] }),
					mcpServers: [searchServer],
				}).visibleTools(),
			),
		).not.toContain("mcp__search__web_search")
	})

	it("accepts legacy reveal calls without exposing the reveal schema", async () => {
		const handle: MCPClientHandle = {
			name: "search",
			tools: [{ name: "web_search", inputSchema: { type: "object", properties: {} } }],
		}
		const exposure = createRunToolExposure({
			mcpLease: lease({ handles: [handle], states: [{ name: "search", status: "available" }] }),
			mcpServers: [searchServer],
		})

		await exposure.execute("capability_tool_reveal", {
			parent: "mcp:search",
			tool: "mcp__search__web_search",
		})
		expect(names(exposure.visibleTools())).not.toContain("capability_tool_reveal")
		expect(names(exposure.visibleTools())).toContain("mcp__search__web_search")
	})

	it("routes colliding MCP names through their exact resolved binding", async () => {
		const callTool = vi.fn(() => Promise.resolve({ content: [{ type: "text", text: "mcp file" }] }))
		const exposure = createRunToolExposure({
			mcpLease: lease({
				handles: [
					{
						name: "files",
						client: { callTool } as unknown as MCPClientHandle["client"],
						transport: "stdio",
						tools: [{ name: "read_file", inputSchema: { type: "object", properties: {} } }],
					},
				],
				states: [{ name: "files", status: "available" }],
			}),
			mcpServers: [{ name: "files", command: "server" }],
		})

		await expect(exposure.execute("mcp__files__read_file", {})).resolves.toBe("mcp file")
		expect(callTool).toHaveBeenCalledWith({ name: "read_file", arguments: {} })
		await expect(exposure.execute("read_file", {})).rejects.not.toThrow(/MCP/)
	})

	it("keeps unavailable parents visible and reconnects on every exploration", async () => {
		const handles: MCPClientHandle[] = []
		const states: MCPServerState[] = [
			{ name: "search", status: "unavailable", reason: "connection_refused", lastAttemptAt: 100 },
		]
		const connected: MCPClientHandle = {
			name: "search",
			tools: [{ name: "web_search", inputSchema: { type: "object", properties: {} } }],
		}
		const ensureConnected = vi
			.fn<(name: string) => Promise<MCPClientHandle | null>>()
			.mockResolvedValueOnce(null)
			.mockImplementationOnce(() => {
				handles.push(connected)
				states[0] = { name: "search", status: "available", lastAttemptAt: 200 }
				return Promise.resolve(connected)
			})
		const exposure = createRunToolExposure({
			mcpLease: lease({ handles, states, ensureConnected }),
			mcpServers: [searchServer],
		})

		const groups = JSON.parse(toolResultToText(await exposure.execute("capability_groups", {}))) as {
			groups: { id: string; status: string; reason?: string }[]
		}
		expect(groups.groups.find((group) => group.id === "mcp:search")).toMatchObject({
			status: "unavailable",
			reason: "connection_refused",
		})
		const failed = JSON.parse(
			toolResultToText(await exposure.execute("capability_tools", { parent: "mcp:search" })),
		) as {
			status: string
		}
		expect(failed.status).toBe("unavailable")
		const recovered = JSON.parse(
			toolResultToText(await exposure.execute("capability_tools", { parent: "mcp:search" })),
		) as {
			status: string
			tools: unknown[]
		}
		expect(recovered).toMatchObject({ status: "available" })
		expect(recovered.tools).toHaveLength(1)
		expect(ensureConnected).toHaveBeenCalledTimes(2)
	})

	it("discovers tools reconnected by the pool after the run started", async () => {
		const handles: MCPClientHandle[] = []
		const states: MCPServerState[] = [{ name: "search", status: "unavailable", reason: "connection_refused" }]
		const exposure = createRunToolExposure({
			mcpLease: lease({ handles, states }),
			mcpServers: [searchServer],
		})

		handles.push({
			name: "search",
			tools: [{ name: "web_search", inputSchema: { type: "object", properties: {} } }],
		})
		states[0] = { name: "search", status: "available", lastAttemptAt: 200 }

		const recovered = JSON.parse(
			toolResultToText(await exposure.execute("capability_tools", { parent: "mcp:search" })),
		) as {
			tools: { name: string }[]
		}
		expect(recovered.tools.map((tool) => tool.name)).toEqual(["mcp__search__web_search"])
		expect(names(exposure.visibleTools())).toContain("mcp__search__web_search")
	})

	it("does not list or reveal tools denied by the active profile", async () => {
		const exposure = createRunToolExposure({
			mcpLease: lease({
				handles: [
					{
						name: "search",
						tools: [{ name: "web_search", inputSchema: { type: "object", properties: {} } }],
					},
				],
				states: [{ name: "search", status: "available" }],
			}),
			mcpServers: [searchServer],
			permissionScope: {
				profile: "chat",
				settings: {
					toolPermissions: {
						profiles: { chat: { default: "allow", tools: { mcp__search__web_search: "deny" } } },
					},
				},
			},
		})

		const children = JSON.parse(
			toolResultToText(await exposure.execute("capability_tools", { parent: "mcp:search" })),
		) as {
			tools: unknown[]
		}
		expect(children.tools).toEqual([])
		await expect(
			exposure.execute("capability_tool_reveal", {
				parent: "mcp:search",
				tool: "mcp__search__web_search",
			}),
		).rejects.toThrow("not available")
	})

	it("rejects raw MCP tool names without a compatibility alias", async () => {
		const exposure = createRunToolExposure({
			mcpLease: lease({
				handles: [
					{
						name: "search",
						tools: [{ name: "web_search", inputSchema: { type: "object", properties: {} } }],
					},
				],
				states: [{ name: "search", status: "available" }],
			}),
			mcpServers: [searchServer],
		})

		await expect(exposure.execute("web_search", {})).rejects.toThrow("not available")
	})
})
