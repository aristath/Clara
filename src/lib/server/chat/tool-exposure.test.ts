import { toolResultToText, type ToolResult } from "../tools/types"
import { describe, expect, it, vi } from "vitest"
import type OpenAI from "openai"
import type { MCPServerConfig } from "$lib/types/settings"
import type { MCPClientHandle } from "../integrations/mcp"
import type { MCPPoolLease, MCPServerState } from "../integrations/mcp-pool"
import { acquireMcpPool, shutdownPool } from "../integrations/mcp-pool"
import * as mcp from "../integrations/mcp"
import { createRunToolExposure, toolInventoryMessage } from "./tool-exposure"

function names(tools: OpenAI.Chat.ChatCompletionTool[]): string[] {
	return tools.flatMap((tool) => (tool.type === "function" ? [tool.function.name] : []))
}

function inventory(exposure: ReturnType<typeof createRunToolExposure>): string[] {
	const content = toolInventoryMessage(exposure).content
	if (typeof content !== "string") throw new Error("Inventory must be text")
	return JSON.parse(content.split("Available tool names: ")[1]) as string[]
}

function searchResult(result: string | ToolResult): {
	status: "matched" | "unavailable" | "no_match"
	tools: { name: string }[]
	unavailable_tools: { name: string; reason: string }[]
} {
	return JSON.parse(toolResultToText(result)) as ReturnType<typeof searchResult>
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
	it("keeps retired capture helpers out of model discovery", async () => {
		const exposure = createRunToolExposure({ mcpLease: lease({}), mcpServers: [] })
		for (const name of ["legacy_memory_prepare", "legacy_memory_store"]) {
			expect(inventory(exposure)).not.toContain(name)
			expect(searchResult(await exposure.execute("tool_search", { query: name })).tools).toEqual([])
			await expect(exposure.dispatch!(name, {}, "capture", { runId: "run", workspace: "/tmp" })).rejects.toThrow(
				"Unknown or unavailable tool",
			)
		}
		expect(inventory(exposure)).toContain("run_playbook")
	})
	it.each([
		["list memories", "memory_query"],
		["search memories", "memory_query"],
		["store memory", "memory_record"],
		["save memory", "memory_record"],
		["remember memory", "memory_record"],
		["update memory", "memory_record"],
		["edit memory", "memory_record"],
		["delete memory", "memory_record"],
		["conversation note", "conversation_memory_write"],
	])("discovers the canonical memory tool for %s", async (query, name) => {
		const exposure = createRunToolExposure({ mcpLease: lease({}), mcpServers: [] })
		const result = searchResult(await exposure.execute("tool_search", { query }))
		expect(result.status).toBe("matched")
		expect(result.tools[0].name).toBe(name)
		expect(names(exposure.visibleTools())).toContain(name)
	})
	it.each([
		"remember_memory",
		"search_memories",
		"list_memories",
		"query_memory_ids",
		"update_memory",
		"delete_memory",
	])("does not advertise or execute the retired %s contract, even with a saved common-tool entry", async (name) => {
		const exposure = createRunToolExposure({
			mcpLease: lease({}),
			mcpServers: [],
			permissionScope: {
				profile: "chat",
				settings: {
					toolPermissions: {
						profiles: {
							chat: {
								default: "allow",
								tools: { [name]: "allow" },
								common: [name],
							},
						},
					},
				},
			},
		})
		expect(inventory(exposure)).not.toContain(name)
		expect(names(exposure.visibleTools())).not.toContain(name)
		const result = searchResult(await exposure.execute("tool_search", { query: name }))
		expect(result.tools.map((tool) => tool.name)).not.toContain(name)
		await expect(exposure.dispatch!(name, {}, "retired", { runId: "run", workspace: "/tmp" })).rejects.toThrow(
			"Unknown or unavailable tool",
		)
	})
	it.each(["memory_record", "memory_query", "memory_vocabulary", "memory_graph"])(
		"rejects async dispatch of %s before executing a memory operation",
		async (name) => {
			const exposure = createRunToolExposure({ mcpLease: lease({}), mcpServers: [] })
			await expect(
				exposure.dispatch!(name, { _execution: { mode: "async" } }, "async", {
					runId: "run",
					workspace: "/tmp",
				}),
			).rejects.toThrow("requires wait execution")
		},
	)
	it("exposes working memory and separate scratchpad tools immediately in a persistent chat, respecting denied tools", () => {
		const exposure = createRunToolExposure({
			toolContext: { sessionId: "chat" },
			mcpLease: lease({}),
			mcpServers: [],
			permissionScope: {
				profile: "chat",
				settings: {
					toolPermissions: {
						profiles: {
							chat: {
								default: "allow",
								common: [],
								tools: { conversation_memory_write: "deny", scratchpad_write: "deny" },
							},
						},
					},
				},
			},
		})
		const visible = names(exposure.visibleTools())
		expect(visible).toEqual(
			expect.arrayContaining(["conversation_memory_read", "scratchpad_read", "scratchpad_list"]),
		)
		expect(visible).not.toContain("conversation_memory_write")
		expect(visible).not.toContain("scratchpad_write")
	})
	it("refreshes the names-only inventory as MCP tools become available without loading their schemas", async () => {
		const handles: MCPClientHandle[] = []
		const exposure = createRunToolExposure({ mcpLease: lease({ handles }), mcpServers: [searchServer] })
		expect(names(exposure.visibleTools())).toEqual(["tool_search"])
		expect(inventory(exposure)).toContain("media_get")
		handles.push({
			name: "search",
			tools: [
				{
					name: "find_nebulas",
					description: "Find nebula observations",
					inputSchema: { type: "object", properties: {} },
				},
			],
		})
		expect(inventory(exposure)).toContain("mcp__search__find_nebulas")
		expect(names(exposure.visibleTools())).toEqual(["tool_search"])
		await exposure.execute("tool_search", { query: "media_get" })
		expect(names(exposure.visibleTools())).toContain("media_get")
		await exposure.execute("tool_search", { query: "no nonexistent results" })
		expect(names(exposure.visibleTools())).toEqual(["tool_search"])
		expect(inventory(exposure)).toEqual(expect.arrayContaining(["media_get", "mcp__search__find_nebulas"]))
		handles.splice(0)
		expect(inventory(exposure)).not.toContain("mcp__search__find_nebulas")
	})
	it("exposes only user-selected common tools alongside search, respecting permission and advanced-tool gates", async () => {
		const exposure = createRunToolExposure({
			mcpLease: lease({}),
			mcpServers: [],
			permissionScope: {
				profile: "chat",
				settings: {
					toolPermissions: {
						profiles: {
							chat: {
								default: "allow",
								tools: { event_item_add: "deny" },
								common: ["event_query", "event_item_add", "run_shell", "read_file"],
							},
						},
					},
				},
			},
		})
		expect(names(exposure.visibleTools())).toEqual(["tool_search", "event_query"])
		const available = inventory(exposure)
		expect(available).toEqual(expect.arrayContaining(["tool_search", "media_get"]))
		for (const denied of ["event_item_add", "run_shell", "read_file", "write_file"])
			expect(available).not.toContain(denied)
		const result = JSON.parse(
			toolResultToText(await exposure.execute("tool_search", { query: "run shell read file" })),
		) as { tools: { name: string }[] }
		expect(result.tools.map((tool) => tool.name)).not.toContain("run_shell")
		expect(result.tools.map((tool) => tool.name)).not.toContain("read_file")
		await expect(exposure.execute("run_shell", { command: "must not execute" })).rejects.toThrow(
			"requires advanced tools",
		)
	})

	it("finds individual deferred tools in one search and uses their live MCP binding", async () => {
		const callTool = vi.fn().mockResolvedValue({ content: [{ type: "text", text: "found" }] })
		const handle: MCPClientHandle = {
			name: "search",
			client: { callTool } as unknown as MCPClientHandle["client"],
			tools: [
				{
					name: "find_nebulas",
					description: "Find nebulas in telescope observations",
					inputSchema: { type: "object", properties: { query: { type: "string" } }, required: ["query"] },
				},
				{
					name: "delete_observations",
					description: "Delete telescope observations",
					inputSchema: { type: "object", properties: {} },
				},
			],
		}
		const exposure = createRunToolExposure({ mcpLease: lease({ handles: [handle] }), mcpServers: [searchServer] })
		expect(names(exposure.visibleTools())).toEqual(["tool_search"])
		const result = JSON.parse(
			toolResultToText(
				await exposure.dispatch!("tool_search", { query: "nebulas", limit: 1 }, "discovery", {
					runId: "run",
					workspace: "/tmp",
				}),
			),
		) as { tools: { name: string }[] }
		expect(result.tools.map((tool) => tool.name)).toEqual(["mcp__search__find_nebulas"])
		expect(names(exposure.visibleTools())).toEqual(["tool_search", "mcp__search__find_nebulas"])
		await exposure.execute("mcp__search__find_nebulas", { query: "Orion" })
		expect(callTool).toHaveBeenCalledWith({ name: "find_nebulas", arguments: { query: "Orion" } })
		await exposure.execute("tool_search", { query: "delete observations", limit: 1 })
		expect(names(exposure.visibleTools())).toContain("mcp__search__delete_observations")
	})

	it("keeps search available under default-deny and does not reveal denied matches", async () => {
		const exposure = createRunToolExposure({
			mcpLease: lease({}),
			mcpServers: [],
			permissionScope: {
				profile: "chat",
				settings: {
					toolPermissions: {
						profiles: { chat: { default: "deny", tools: { event_query: "allow" }, common: [] } },
					},
				},
			},
		})
		const result = JSON.parse(
			toolResultToText(await exposure.execute("tool_search", { query: "calendar events" })),
		) as { tools: { name: string }[] }
		expect(result.tools.map((tool) => tool.name)).toEqual(["event_query"])
		expect(names(exposure.visibleTools())).toEqual(["tool_search", "event_query"])
		await expect(
			exposure.dispatch!("tool_search", { query: "events", _execution: { mode: "async" } }, "bad", {
				runId: "run",
				workspace: "/tmp",
			}),
		).rejects.toThrow("immediate wait")
	})

	it("preloads common MCP tools without opening sibling schemas", () => {
		const handle: MCPClientHandle = {
			name: "search",
			tools: [
				{ name: "web_search", inputSchema: { type: "object", properties: {} } },
				{ name: "other", inputSchema: { type: "object", properties: {} } },
			],
		}
		const exposure = createRunToolExposure({
			mcpLease: lease({ handles: [handle] }),
			mcpServers: [searchServer],
			permissionScope: {
				profile: "chat",
				settings: {
					toolPermissions: {
						profiles: { chat: { default: "allow", tools: {}, common: ["mcp__search__web_search"] } },
					},
				},
			},
		})
		expect(names(exposure.visibleTools())).toEqual(["tool_search", "mcp__search__web_search"])
	})

	it("expires unused discoveries at model-step boundaries and retains invoked tools, including failed calls", async () => {
		const callTool = vi.fn().mockRejectedValue(new Error("temporary failure"))
		const handle: MCPClientHandle = {
			name: "search",
			client: { callTool } as unknown as MCPClientHandle["client"],
			tools: [
				{
					name: "read_records",
					description: "Read nebula records",
					inputSchema: { type: "object", properties: {} },
				},
				{
					name: "delete_records",
					description: "Delete nebula records",
					inputSchema: { type: "object", properties: {} },
				},
			],
		}
		const exposure = createRunToolExposure({ mcpLease: lease({ handles: [handle] }), mcpServers: [searchServer] })
		await exposure.execute("tool_search", { query: "nebula records" })
		expect(names(exposure.visibleTools())).toEqual([
			"tool_search",
			"mcp__search__read_records",
			"mcp__search__delete_records",
		])
		// Planning reads are idempotent; only the completed model turn consumes discoveries.
		expect(names(exposure.visibleTools())).toHaveLength(3)
		exposure.completeStep!(["mcp__search__read_records"])
		expect(names(exposure.visibleTools())).toEqual(["tool_search", "mcp__search__read_records"])
		await expect(exposure.execute("mcp__search__read_records", {})).rejects.toThrow("temporary failure")
		await exposure.execute("tool_search", { query: "mcp__search__delete_records" })
		exposure.completeStep!([])
		expect(names(exposure.visibleTools())).toEqual([
			"tool_search",
			"mcp__search__read_records",
			"mcp__search__delete_records",
		])
	})

	it("replaces search candidates instead of accumulating them and clears them after no matches", async () => {
		const exposure = createRunToolExposure({ mcpLease: lease({}), mcpServers: [] })
		await exposure.execute("tool_search", { query: "event_query" })
		expect(names(exposure.visibleTools())).toContain("event_query")
		await exposure.execute("tool_search", { query: "todo_query" })
		expect(names(exposure.visibleTools())).toContain("todo_query")
		expect(names(exposure.visibleTools())).not.toContain("event_query")
		const result = searchResult(await exposure.execute("tool_search", { query: "quantum teleportation" }))
		expect(result).toMatchObject({ status: "no_match", tools: [] })
		expect(names(exposure.visibleTools())).toEqual(["tool_search"])
	})

	it("reports disabled exact names without loading their schemas or suggesting unrelated tools", async () => {
		const exposure = createRunToolExposure({
			mcpLease: lease({}),
			mcpServers: [],
			permissionScope: {
				profile: "chat",
				settings: {
					toolPermissions: { profiles: { chat: { default: "allow", tools: { event_query: "deny" } } } },
				},
			},
		})
		for (const [query, reason] of [
			["run_shell", "requires advanced tools"],
			["event_query", "denied for"],
		]) {
			const result = searchResult(await exposure.execute("tool_search", { query }))
			expect(result).toMatchObject({ status: "unavailable", tools: [] })
			expect(result.unavailable_tools).toHaveLength(1)
			expect(result.unavailable_tools[0].name).toBe(query)
			expect(result.unavailable_tools[0].reason).toContain(reason)
		}
		exposure.completeStep!(["run_shell", "event_query"])
		expect(names(exposure.visibleTools())).toEqual(["tool_search"])
	})

	it("connects the named MCP source for exact searches without opening unrelated sources", async () => {
		const handles: MCPClientHandle[] = []
		const ensureConnected = vi.fn(() => {
			const handle: MCPClientHandle = {
				name: "search",
				tools: [{ name: "find_records", inputSchema: { type: "object", properties: {} } }],
			}
			handles.push(handle)
			return Promise.resolve(handle)
		})
		const exposure = createRunToolExposure({
			mcpLease: lease({ handles, ensureConnected }),
			mcpServers: [searchServer, { name: "other", command: "unused" }],
		})
		const result = searchResult(await exposure.execute("tool_search", { query: "mcp__search__find_records" }))
		expect(result).toMatchObject({ status: "matched", tools: [{ name: "mcp__search__find_records" }] })
		expect(ensureConnected).toHaveBeenCalledExactlyOnceWith("search", expect.any(Object))
	})

	it("supports an exact service name containing underscores without confusing it with a missing tool", async () => {
		const handles: MCPClientHandle[] = []
		const ensureConnected = vi.fn((name: string) => {
			const handle: MCPClientHandle = {
				name,
				tools: [{ name: "find_records", inputSchema: { type: "object", properties: {} } }],
			}
			handles.push(handle)
			return Promise.resolve(handle)
		})
		const exposure = createRunToolExposure({
			mcpLease: lease({ handles, ensureConnected }),
			mcpServers: [{ name: "deep_search", command: "unused" }],
		})
		const result = searchResult(await exposure.execute("tool_search", { query: "deep_search" }))
		expect(result).toMatchObject({ status: "matched", tools: [{ name: "mcp__deep_search__find_records" }] })
		expect(ensureConnected).toHaveBeenCalledExactlyOnceWith("deep_search", expect.any(Object))
	})

	it("replays the failing chat's searches without retaining unused or unrelated tool schemas", async () => {
		const common = ["generate_image", "tool_job_status", "tool_job_wait"]
		const exposure = createRunToolExposure({
			mcpLease: lease({}),
			mcpServers: [],
			permissionScope: {
				profile: "chat",
				settings: { toolPermissions: { profiles: { chat: { default: "allow", tools: {}, common } } } },
			},
		})
		// These are the eighteen recorded queries from messages 8806 and 8814.
		const queries = [
			"run_shell",
			"read_file write_file file tools attach_image save_media asset",
			"generate image with reference_paths identity face",
			"generate_image",
			"run shell command list files ls",
			"run_shell execute command terminal",
			"shell",
			"image generation job status B60 queue GPU",
			"read_tool_result page through saved tool result output",
			"read saved result file job result storage version page",
			"shell command find files grep list directory search filesystem",
			"media library list assets images generated saved files",
			"media library asset list download get image by asset id",
			"list files directory run shell command filesystem",
			"library media images list owned assets search",
			"run shell command list files read file",
			"find files on disk search directory path png media assets",
			"list media assets images library user store",
		]
		for (const query of queries) {
			exposure.completeStep!([])
			const result = searchResult(await exposure.execute("tool_search", { query }))
			// "shell" genuinely matches Himalaya completion. It must expire, rather
			// than accumulate with subsequent discoveries. Mixed-topic queries must
			// not inject unrelated mail/phone/cooking capabilities on a partial match.
			if (query !== "shell")
				expect(
					result.tools.map((tool) => tool.name).filter((name) => /^(himalaya_|phone_|cooking_)/u.test(name)),
				).toEqual([])
		}
		exposure.completeStep!([])
		expect(new Set(names(exposure.visibleTools()))).toEqual(new Set(["tool_search", ...common]))
		for (const [query, expected] of [
			["media list", "media_list"],
			["calendar events", "event_query"],
			["generate image", "generate_image"],
		]) {
			const result = searchResult(await exposure.execute("tool_search", { query, limit: 1 }))
			expect(result).toMatchObject({ status: "matched", tools: [{ name: expected }] })
		}
	})

	it("reconnects matching sources and reports failed sources while retaining local matches", async () => {
		const handles: MCPClientHandle[] = []
		const ensureConnected = vi.fn((name: string) => {
			if (name === "broken") return Promise.resolve(null)
			const handle: MCPClientHandle = {
				name,
				tools: [
					{
						name: "find_planets",
						description: "Find planets",
						inputSchema: { type: "object", properties: {} },
					},
				],
			}
			handles.push(handle)
			return Promise.resolve(handle)
		})
		const exposure = createRunToolExposure({
			mcpLease: lease({ handles, ensureConnected }),
			mcpServers: [
				{ name: "telescope", title: "Planets", command: "unused" },
				{ name: "broken", title: "Calendar events", command: "unused" },
			],
		})
		const planets = JSON.parse(toolResultToText(await exposure.execute("tool_search", { query: "planets" }))) as {
			tools: { name: string }[]
		}
		expect(planets.tools.map((tool) => tool.name)).toContain("mcp__telescope__find_planets")
		expect(ensureConnected).toHaveBeenCalledTimes(1)
		const events = JSON.parse(
			toolResultToText(await exposure.execute("tool_search", { query: "calendar events" })),
		) as { tools: { name: string }[]; unavailable_sources: { name: string }[] }
		expect(events.tools.map((tool) => tool.name)).toContain("event_query")
		expect(events.unavailable_sources).toContainEqual(
			expect.objectContaining({ name: "broken", status: "unavailable" }),
		)
	})

	it("returns local results and failure status with the real pool when a matching MCP is offline", async () => {
		const connect = vi.spyOn(mcp, "connectMCPServer").mockRejectedValue(new Error("connection refused"))
		try {
			const servers = [{ name: "broken", title: "Calendar events", command: "unused" }]
			const pool = await acquireMcpPool(servers)
			const exposure = createRunToolExposure({ mcpLease: pool, mcpServers: servers })
			const result = JSON.parse(
				toolResultToText(await exposure.execute("tool_search", { query: "calendar events" })),
			) as {
				tools: { name: string }[]
				unavailable_sources: { name: string; status: string; reason: string }[]
			}
			expect(result.tools.map((tool) => tool.name)).toContain("event_query")
			expect(result.unavailable_sources).toContainEqual(
				expect.objectContaining({ name: "broken", status: "unavailable", reason: "connection_refused" }),
			)
			expect(connect).toHaveBeenCalledTimes(2)
			await pool.release()
		} finally {
			await shutdownPool()
			connect.mockRestore()
		}
	})

	it("waits for a pending common MCP connection without opening its sibling schemas", async () => {
		const handles: MCPClientHandle[] = []
		const ensureConnected = vi.fn(() => {
			const handle: MCPClientHandle = {
				name: "search",
				tools: [
					{ name: "web_search", inputSchema: { type: "object", properties: {} } },
					{ name: "other", inputSchema: { type: "object", properties: {} } },
				],
			}
			handles.push(handle)
			return Promise.resolve(handle)
		})
		const exposure = createRunToolExposure({
			mcpLease: lease({ handles, ensureConnected }),
			mcpServers: [searchServer, { name: "unrelated", command: "unused" }],
			permissionScope: {
				profile: "chat",
				settings: {
					toolPermissions: {
						profiles: { chat: { default: "allow", tools: {}, common: ["mcp__search__web_search"] } },
					},
				},
			},
		})
		expect(names(exposure.visibleTools())).toEqual(["tool_search"])
		await exposure.prepareCommonTools!()
		expect(ensureConnected).toHaveBeenCalledExactlyOnceWith("search", { signal: undefined, timeoutMs: 1_000 })
		expect(names(exposure.visibleTools())).toEqual(["tool_search", "mcp__search__web_search"])
	})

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

		expect(names(exposure.visibleTools())).toEqual(["tool_search"])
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

	it("lists the complete local cooking capability without opening its schemas", async () => {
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
		expect(names(exposure.visibleTools())).toEqual(["tool_search"])
	})

	it("lists only focused email operations in one group without opening schemas", async () => {
		const exposure = createRunToolExposure({ mcpLease: lease({}), mcpServers: [] })
		const result = JSON.parse(toolResultToText(await exposure.execute("capability_groups", {}))) as {
			groups: { id: string; title: string }[]
		}
		const emails = result.groups.filter((g) => g.title.startsWith("Email"))
		expect(emails).toHaveLength(1)
		const tools = new Set<string>()
		for (const group of emails) {
			const children = JSON.parse(
				toolResultToText(await exposure.execute("capability_tools", { parent: group.id })),
			) as { tools: { name: string }[] }
			for (const child of children.tools) tools.add(child.name)
		}
		expect(tools.size).toBe(23)
		expect(tools).not.toContain("himalaya_gmail_settings_filters_create")
		expect(tools).toContain("himalaya_mailbox_create")
		expect(tools).toContain("himalaya_message_tags_update")
		expect(tools).toContain("himalaya_message_reply_all")
		expect(names(exposure.visibleTools())).toEqual(["tool_search"])
	})

	it("lists bounded child metadata without exposing child schemas", async () => {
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

		expect(names(exposure.visibleTools())).toEqual(["tool_search"])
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
			tools: [
				{ name: "web_search", inputSchema: { type: "object", properties: {} } },
				{ name: "other", inputSchema: { type: "object", properties: {} } },
			],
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
		expect(names(exposure.visibleTools())).not.toContain("mcp__search__other")
		exposure.completeStep!([])
		expect(names(exposure.visibleTools())).toEqual(["tool_search", "mcp__search__web_search"])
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
		expect(names(exposure.visibleTools())).not.toContain("mcp__search__web_search")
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

it("preloads recipe management only for runtimes that execute shortcodes and respects denial", () => {
	const exposure = createRunToolExposure({ shortcodesEnabled: true, mcpLease: lease({}), mcpServers: [] })
	expect(names(exposure.visibleTools())).toEqual(["tool_search", "shortcode_recipes"])
	const denied = createRunToolExposure({
		shortcodesEnabled: true,
		mcpLease: lease({}),
		mcpServers: [],
		permissionScope: {
			profile: "chat",
			settings: {
				toolPermissions: { profiles: { chat: { default: "allow", tools: { shortcode_recipes: "deny" } } } },
			},
		},
	})
	expect(names(denied.visibleTools())).toEqual(["tool_search"])
	expect(names(denied.availableDefinitions!())).not.toContain("shortcode_recipes")
})
