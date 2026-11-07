import { currentUserId } from "../core/users"
import { toolResultToText, type ToolResult } from "../tools/types"
import { afterEach, describe, expect, it, vi } from "vitest"
import type OpenAI from "openai"
import type { MCPServerConfig } from "$lib/types/settings"
import type { MCPClientHandle } from "../integrations/mcp"
import type { MCPPoolLease, MCPServerState } from "../integrations/mcp-pool"
import { acquireMcpPool, shutdownPool } from "../integrations/mcp-pool"
import * as mcp from "../integrations/mcp"
import { createRunToolExposure as originalExposure } from "./tool-exposure"
import { compareToolPolicyPredecessor } from "./tool-policy-predecessor-comparison"
const createRunToolExposure = compareToolPolicyPredecessor(originalExposure)
afterEach(() => vi.restoreAllMocks())

const initialTools = ["tools_list", "generate_image", "edit_image"]

function names(tools: OpenAI.Chat.ChatCompletionTool[]): string[] {
	return tools.flatMap((tool) => (tool.type === "function" ? [tool.function.name] : []))
}
function inventory(exposure: ReturnType<typeof createRunToolExposure>): string[] {
	return names(exposure.availableDefinitions!())
}
function result(value: string | ToolResult): {
	status: string
	complete: boolean
	group: string
	groups: { id: string; description: string }[]
	tools: { name: string; description: string }[]
	unavailable_sources: { name: string; status: string; reason: string }[]
} {
	return JSON.parse(toolResultToText(value)) as ReturnType<typeof result>
}
function lease(input: {
	handles?: MCPClientHandle[]
	states?: MCPServerState[]
	ensureConnected?: (name: string) => Promise<MCPClientHandle | null>
}): MCPPoolLease {
	return {
		handles: () => input.handles ?? [],
		states: () =>
			input.states ?? (input.handles ?? []).map((handle) => ({ name: handle.name, status: "available" })),
		ensureConnected: input.ensureConnected ?? (() => Promise.resolve(null)),
		release: () => Promise.resolve(),
	}
}
const searchServer: MCPServerConfig = {
	name: "searxng",
	title: "Search",
	description: "Search the web",
	command: "server",
}
function searchHandle(name = "searxng"): MCPClientHandle {
	return {
		name,
		tools: [
			{
				name: "web_search",
				description: "Search the web",
				inputSchema: { type: "object", properties: { query: { type: "string" } }, required: ["query"] },
			},
			{ name: "other", description: "Another operation", inputSchema: { type: "object", properties: {} } },
		],
	}
}

describe("run-scoped tool exposure", () => {
	it.each(["inner_thought", "inner_autonomy"] as const)(
		"allows file discovery and reads in %s while retaining default write and shell denials",
		async (profile) => {
			const exposure = createRunToolExposure({
				permissionScope: { profile, settings: {} },
				mcpLease: lease({}),
				mcpServers: [],
			})
			const files = result(await exposure.execute("tools_list", { group: "files" })).tools.map(
				(tool) => tool.name,
			)
			expect(files).toEqual(expect.arrayContaining(["read_file", "list_directory"]))
			for (const name of ["write_file", "run_shell"]) {
				expect(inventory(exposure)).not.toContain(name)
				await expect(exposure.execute(name, {})).rejects.toThrow("denied")
			}
		},
	)

	it.each(["read_file", "list_directory"])(
		"still honors an explicit %s denial without advanced tools",
		async (name) => {
			const exposure = createRunToolExposure({
				permissionScope: {
					profile: "chat",
					settings: {
						toolPermissions: { profiles: { chat: { default: "allow", tools: { [name]: "deny" } } } },
					},
				},
				mcpLease: lease({}),
				mcpServers: [],
			})
			expect(inventory(exposure)).not.toContain(name)
			const files = result(await exposure.execute("tools_list", { group: "files" })).tools.map(
				(tool) => tool.name,
			)
			expect(files).not.toContain(name)
			await expect(exposure.execute(name, {})).rejects.toThrow("denied")
		},
	)

	it("advertises the permitted group guide immediately without connecting or revealing other operational schemas", () => {
		const ensureConnected = vi.fn(() => Promise.resolve(null))
		const exposure = createRunToolExposure({
			toolContext: { sessionId: "chat" },
			mcpLease: lease({ ensureConnected }),
			mcpServers: [searchServer],
		})
		expect(names(exposure.visibleTools())).toEqual(initialTools)
		const definition = exposure.visibleTools()[0]
		if (definition.type !== "function") throw new Error("Expected function")
		expect(definition.function.description).toContain('"web": Web search, URL reading and browser interaction')
		expect(definition.function.description).toContain(
			'"conversation-memory": Read and write persistent notes for this conversation',
		)
		expect(definition.function.parameters?.properties).toHaveProperty(
			"group.enum",
			expect.arrayContaining(["web", "conversation-memory", "images"]),
		)
		expect(inventory(exposure)).toEqual(expect.arrayContaining(["generate_speech", "conversation_memory_write"]))
		expect(ensureConnected).not.toHaveBeenCalled()
		expect(exposure.discoveryToolNames!()).toEqual(["tools_list"])
	})

	it("lists groups without disturbing loaded tools or connecting any source", async () => {
		const ensureConnected = vi.fn(() => Promise.resolve(null))
		const exposure = createRunToolExposure({ mcpLease: lease({ ensureConnected }), mcpServers: [searchServer] })
		await exposure.execute("tools_list", { group: "conversation-memory" })
		const before = names(exposure.visibleTools())
		const listed = result(await exposure.execute("tools_list", {}))
		expect(listed.status).toBe("groups")
		expect(listed.groups.some((group) => group.id === "web" && group.description.length > 0)).toBe(true)
		expect(names(exposure.visibleTools())).toEqual(before)
		expect(ensureConnected).not.toHaveBeenCalled()
	})

	it("discovers every tool in a group, independent of descriptions and without a result cap", async () => {
		const handles = [searchHandle()]
		for (let i = 0; i < 12; i++)
			handles[0].tools.push({ name: `extra_${i}`, inputSchema: { type: "object", properties: {} } })
		const exposure = createRunToolExposure({ mcpLease: lease({ handles }), mcpServers: [searchServer] })
		const listed = result(await exposure.execute("tools_list", { group: "web" }))
		expect(listed).toMatchObject({ status: "listed", complete: true, unavailable_sources: [] })
		expect(listed.tools).toHaveLength(15)
		expect(listed.tools.map((tool) => tool.name)).toEqual(
			expect.arrayContaining(["read_url", "mcp__searxng__web_search", "mcp__searxng__extra_11"]),
		)
		expect(names(exposure.visibleTools())).toContain("mcp__searxng__web_search")
		expect(names(exposure.visibleTools())).not.toContain("event_query")
	})

	it("connects both configured web adapters on the first group call without opening unrelated sources", async () => {
		const handles: MCPClientHandle[] = []
		const ensureConnected = vi.fn((name: string) => {
			const handle = searchHandle(name)
			handles.push(handle)
			return Promise.resolve(handle)
		})
		const exposure = createRunToolExposure({
			mcpLease: lease({ handles, ensureConnected }),
			mcpServers: [
				searchServer,
				{ name: "firefox", command: "browser" },
				{ name: "sentinel", command: "investments" },
			],
		})
		const listed = result(
			await exposure.dispatch!("tools_list", { group: "web" }, "discover", { runId: "run", workspace: "/tmp" }),
		)
		expect(listed.tools.map((tool) => tool.name)).toEqual(
			expect.arrayContaining(["read_url", "mcp__searxng__web_search", "mcp__firefox__web_search"]),
		)
		expect(ensureConnected.mock.calls.map(([name]) => name)).toEqual(["searxng", "firefox"])
		expect(ensureConnected).toHaveBeenCalledWith("searxng", expect.objectContaining({ timeoutMs: 1000 }))
	})

	it("supports explicit cross-source groups and preserves arbitrary source identities", async () => {
		const handles = [searchHandle("custom_search"), searchHandle("deep_search")]
		const exposure = createRunToolExposure({
			mcpLease: lease({ handles }),
			mcpServers: [
				{ name: "custom_search", group: "web", command: "server" },
				{ name: "deep_search", description: "Archive exploration", command: "server" },
			],
		})
		const groups = result(await exposure.execute("tools_list", {})).groups
		expect(groups).toContainEqual({ id: "mcp:deep_search", description: "Archive exploration" })
		expect(result(await exposure.execute("tools_list", { group: "web" })).tools.map((tool) => tool.name)).toContain(
			"mcp__custom_search__web_search",
		)
		expect(
			result(await exposure.execute("tools_list", { group: "mcp:deep_search" })).tools.map((tool) => tool.name),
		).toEqual(["mcp__deep_search__web_search", "mcp__deep_search__other"])
	})

	it("returns valid identifiers for unknown groups without wiping usable schemas", async () => {
		const exposure = createRunToolExposure({ mcpLease: lease({}), mcpServers: [] })
		await exposure.execute("tools_list", { group: "conversation-memory" })
		const before = names(exposure.visibleTools())
		const listed = result(await exposure.execute("tools_list", { group: "web search current news" }))
		expect(listed).toMatchObject({ status: "unknown_group", tools: [] })
		expect(listed.groups.map((group) => group.id)).toContain("web")
		expect(names(exposure.visibleTools())).toEqual(before)
	})

	it.each([{ group: "" }, { group: 7 }, { group: null }, { query: "web search" }, { group: "web", limit: 5 }])(
		"rejects malformed listing arguments %j",
		async (args) => {
			const exposure = createRunToolExposure({ mcpLease: lease({}), mcpServers: [] })
			await expect(exposure.execute("tools_list", args)).rejects.toThrow()
		},
	)

	it("keeps listing available under default-deny and advertises only permitted groups and schemas", async () => {
		const exposure = createRunToolExposure({
			mcpLease: lease({ handles: [searchHandle()] }),
			mcpServers: [searchServer],
			permissionScope: {
				profile: "chat",
				settings: {
					toolPermissions: {
						profiles: {
							chat: {
								default: "deny",
								tools: { event_query: "allow", inner_thought_start: "deny" },
							},
						},
					},
				},
			},
		})
		expect(result(await exposure.execute("tools_list", {})).groups).toEqual([
			{ id: "events", description: "Manage calendar events" },
		])
		expect(
			result(await exposure.execute("tools_list", { group: "events" })).tools.map((tool) => tool.name),
		).toEqual(["event_query"])
		expect(names(exposure.visibleTools())).toEqual(["tools_list", "event_query"])
		await expect(
			exposure.dispatch!("tools_list", { group: "events", _execution: { mode: "async" } }, "bad", {
				runId: "run",
				workspace: "/tmp",
			}),
		).rejects.toThrow("Execution modes were removed")
	})

	it("includes disconnected sources with explicitly permitted child names under default-deny", async () => {
		const handles: MCPClientHandle[] = []
		const ensureConnected = vi.fn(() => {
			const handle = searchHandle()
			handles.push(handle)
			return Promise.resolve(handle)
		})
		const exposure = createRunToolExposure({
			mcpLease: lease({ handles, ensureConnected }),
			mcpServers: [searchServer],
			permissionScope: {
				profile: "chat",
				settings: {
					toolPermissions: {
						profiles: { chat: { default: "deny", tools: { mcp__searxng__web_search: "allow" } } },
					},
				},
			},
		})
		expect(result(await exposure.execute("tools_list", {})).groups).toContainEqual(
			expect.objectContaining({ id: "web" }),
		)
		expect(result(await exposure.execute("tools_list", { group: "web" })).tools.map((tool) => tool.name)).toEqual([
			"mcp__searxng__web_search",
		])
		await expect(exposure.execute("mcp__searxng__other", {})).rejects.toThrow("denied")
	})

	it("keeps a disconnected source discoverable when permitted child identifiers are hashed", async () => {
		const serverName = "archive-" + "x".repeat(60)
		const allowedName = mcp.canonicalMcpToolName(serverName, "web_search")
		const handles: MCPClientHandle[] = []
		const ensureConnected = vi.fn(() => {
			const handle = searchHandle(serverName)
			handles.push(handle)
			return Promise.resolve(handle)
		})
		const exposure = createRunToolExposure({
			mcpLease: lease({ handles, ensureConnected }),
			mcpServers: [{ name: serverName, command: "server" }],
			permissionScope: {
				profile: "chat",
				settings: {
					toolPermissions: { profiles: { chat: { default: "deny", tools: { [allowedName]: "allow" } } } },
				},
			},
		})
		const group = `mcp:${serverName}`
		expect(result(await exposure.execute("tools_list", {})).groups.map((entry) => entry.id)).toContain(group)
		expect(result(await exposure.execute("tools_list", { group })).tools.map((tool) => tool.name)).toEqual([
			allowedName,
		])
	})

	it("replaces unused group schemas while retaining invoked tools, including failures", async () => {
		const handle = searchHandle()
		vi.spyOn(mcp, "callMCPToolByRawName").mockRejectedValue(new Error("temporary failure"))
		const exposure = createRunToolExposure({ mcpLease: lease({ handles: [handle] }), mcpServers: [searchServer] })
		await exposure.execute("tools_list", { group: "events" })
		await exposure.execute("tools_list", { group: "web" })
		expect(names(exposure.visibleTools())).not.toContain("event_query")
		exposure.completeStep!(["mcp__searxng__web_search"])
		expect(names(exposure.visibleTools())).toEqual([
			...initialTools,
			"mcp__searxng__web_search",
			"mcp__searxng__other",
		])
		await expect(exposure.execute("mcp__searxng__web_search", { query: "coffee" })).rejects.toThrow(
			"temporary failure",
		)
		await exposure.execute("tools_list", { group: "conversation-memory" })
		expect(names(exposure.visibleTools())).toContain("mcp__searxng__web_search")
		expect(names(exposure.visibleTools())).toContain("conversation_memory_read")
		expect(names(exposure.visibleTools())).toContain("conversation_memory_write")
	})

	it("keeps the Songya capture family and forwards its server instructions", async () => {
		vi.spyOn(mcp, "callMCPResult").mockImplementation(() =>
			Promise.resolve({
				text: "",
				images: [],
				isError: false,
				structuredContent: { data: { user: currentUserId(), instructions: "", write_schemas: {} } },
			}),
		)
		const handle: MCPClientHandle = {
			name: "songya",
			instructions: "Save memories connected to shared identities.",
			tools: ["prepare_memory", "save_memory", "read_memory"].map((name) => ({
				name,
				inputSchema: { type: "object" },
			})),
		}
		const exposure = createRunToolExposure({
			mcpLease: lease({ handles: [handle] }),
			mcpServers: [{ name: "songya", command: "songya-mcp" }],
		})
		const discovered = JSON.parse(
			toolResultToText(await exposure.execute("tools_list", { group: "mcp:songya" })),
		) as { instructions: { server: string; text: string }[] }
		expect(discovered.instructions).toHaveLength(1)
		expect(discovered.instructions[0].server).toBe("songya")
		expect(discovered.instructions[0].text).toContain(handle.instructions)
		expect(discovered.instructions[0].text).toContain("Clara supplies user")
		for (const name of ["prepare_memory", "save_memory", "read_memory"]) {
			exposure.completeStep!([`mcp__songya__${name}`])
			expect(names(exposure.visibleTools())).toEqual(
				expect.arrayContaining(handle.tools.map((tool) => `mcp__songya__${tool.name}`)),
			)
		}
		await exposure.execute("tools_list", { group: "events" })
		expect(names(exposure.visibleTools())).toContain("mcp__songya__save_memory")
	})

	it("retains the conversation-note family through another discovery for correction and read-back", async () => {
		const exposure = createRunToolExposure({ mcpLease: lease({}), mcpServers: [] })
		await exposure.execute("tools_list", { group: "conversation-memory" })
		exposure.completeStep!(["conversation_memory_read"])
		await exposure.execute("tools_list", { group: "events" })
		expect(names(exposure.visibleTools())).toEqual(
			expect.arrayContaining(["conversation_memory_read", "conversation_memory_write"]),
		)
		expect(names(exposure.visibleTools())).toContain("conversation_memory_write")
	})
	it("retains the used chat tool without retaining unrelated chat operations", async () => {
		const exposure = createRunToolExposure({ mcpLease: lease({}), mcpServers: [] })
		await exposure.execute("tools_list", { group: "chat" })
		exposure.completeStep!(["read_chat_messages"])
		await exposure.execute("tools_list", { group: "events" })
		expect(names(exposure.visibleTools())).toContain("read_chat_messages")
		expect(names(exposure.visibleTools())).not.toContain("create_chat")
		expect(names(exposure.visibleTools())).not.toContain("next_chat_message")
	})
	it("offers image generation and editing on the first request and retains them after unrelated discovery", async () => {
		const exposure = createRunToolExposure({ mcpLease: lease({}), mcpServers: [] })
		expect(names(exposure.visibleTools())).toEqual(initialTools)
		await exposure.execute("tools_list", { group: "events" })
		expect(names(exposure.visibleTools())).toEqual(expect.arrayContaining(["generate_image", "edit_image"]))
		expect(names(exposure.visibleTools())).not.toContain("run_playbook")
	})
	it("honors image permissions on the initial tool surface", () => {
		for (const allowed of ["generate_image", "edit_image", "neither"]) {
			const exposure = createRunToolExposure({
				mcpLease: lease({}),
				mcpServers: [],
				permissionScope: {
					profile: "chat",
					settings: {
						toolPermissions: { profiles: { chat: { default: "deny", tools: { [allowed]: "allow" } } } },
					},
				},
			})
			expect(names(exposure.visibleTools())).toEqual(
				allowed === "neither" ? ["tools_list"] : ["tools_list", allowed],
			)
		}
	})

	it("reports partial discovery and retries an offline source without losing local tools", async () => {
		const handles: MCPClientHandle[] = []
		const states: MCPServerState[] = [{ name: "searxng", status: "unavailable", reason: "connection_refused" }]
		const ensureConnected = vi
			.fn<(name: string) => Promise<MCPClientHandle | null>>()
			.mockResolvedValueOnce(null)
			.mockImplementationOnce(() => {
				const handle = searchHandle()
				handles.push(handle)
				states[0] = { name: "searxng", status: "available" }
				return Promise.resolve(handle)
			})
		const exposure = createRunToolExposure({
			mcpLease: lease({ handles, states, ensureConnected }),
			mcpServers: [searchServer],
		})
		expect(result(await exposure.execute("tools_list", { group: "web" }))).toMatchObject({
			status: "partial",
			complete: false,
			tools: [expect.objectContaining({ name: "read_url" })],
			unavailable_sources: [{ name: "searxng", status: "unavailable", reason: "connection_refused" }],
		})
		expect(result(await exposure.execute("tools_list", { group: "web" }))).toMatchObject({
			status: "listed",
			complete: true,
		})
		expect(ensureConnected).toHaveBeenCalledTimes(2)
	})

	it("reports unavailable when a group has no local tools and its connection rejects", async () => {
		const ensureConnected = vi.fn().mockRejectedValue(new Error("offline"))
		const exposure = createRunToolExposure({
			mcpLease: lease({ ensureConnected }),
			mcpServers: [{ name: "archive", command: "unused" }],
		})
		expect(result(await exposure.execute("tools_list", { group: "mcp:archive" }))).toMatchObject({
			status: "unavailable",
			complete: false,
			tools: [],
			unavailable_sources: [{ name: "archive", status: "unavailable", reason: "connection_failed" }],
		})
	})

	it("returns local tools and source failure with the real connection pool", async () => {
		try {
			const servers = [{ ...searchServer, transport: "http-adapter" as const, url: "http://127.0.0.1:0" }]
			const pool = await acquireMcpPool(servers)
			const exposure = createRunToolExposure({ mcpLease: pool, mcpServers: servers })
			expect(result(await exposure.execute("tools_list", { group: "web" }))).toMatchObject({
				status: "partial",
				complete: false,
				unavailable_sources: [expect.objectContaining({ name: "searxng", reason: "connection_refused" })],
			})
			await pool.release()
		} finally {
			await shutdownPool()
		}
	})

	it("honors cancellation during connection discovery", async () => {
		const controller = new AbortController()
		const ensureConnected = vi.fn(() => {
			controller.abort()
			return Promise.resolve(null)
		})
		const exposure = createRunToolExposure({
			signal: controller.signal,
			mcpLease: lease({ ensureConnected }),
			mcpServers: [searchServer],
		})
		await expect(exposure.execute("tools_list", { group: "web" })).rejects.toThrow()
		expect(names(exposure.visibleTools())).toEqual(initialTools)
	})

	it("refreshes groups and schemas as sources connect, disconnect and permissions change", async () => {
		const handles: MCPClientHandle[] = []
		const scope = {
			profile: "chat" as const,
			settings: {
				toolPermissions: {
					profiles: { chat: { default: "allow" as const, tools: {} as Record<string, "allow" | "deny"> } },
				},
			},
		}
		const exposure = createRunToolExposure({
			mcpLease: lease({ handles }),
			mcpServers: [searchServer],
			permissionScope: scope,
		})
		handles.push(searchHandle())
		await exposure.execute("tools_list", { group: "web" })
		expect(names(exposure.visibleTools())).toContain("mcp__searxng__web_search")
		scope.settings.toolPermissions.profiles.chat.tools.mcp__searxng__web_search = "deny"
		expect(names(exposure.visibleTools())).not.toContain("mcp__searxng__web_search")
		handles.splice(0)
		expect(inventory(exposure)).not.toContain("mcp__searxng__other")
		expect(result(await exposure.execute("tools_list", {})).groups).toContainEqual(
			expect.objectContaining({ id: "web" }),
		)
	})

	it.each(["tool_search", "capability_groups", "capability_tools", "capability_tool_reveal"])(
		"does not advertise or execute retired discovery %s",
		async (name) => {
			const exposure = createRunToolExposure({ mcpLease: lease({}), mcpServers: [] })
			expect(exposure.isDiscoveryTool(name)).toBe(false)
			expect(inventory(exposure)).not.toContain(name)
			await expect(exposure.execute(name, {})).rejects.toThrow("not available")
			await expect(exposure.dispatch!(name, {}, "retired", { runId: "run", workspace: "/tmp" })).rejects.toThrow(
				"Unknown or unavailable tool",
			)
		},
	)

	it("starts each run with direct controls and discovery and bounds descriptions without truncating schemas", async () => {
		const handle = searchHandle()
		handle.tools[0].description = "x".repeat(700)
		const options = { mcpLease: lease({ handles: [handle] }), mcpServers: [searchServer] }
		const exposure = createRunToolExposure(options)
		expect(
			result(await exposure.execute("tools_list", { group: "web" })).tools.find(
				(tool) => tool.name === "mcp__searxng__web_search",
			)!.description,
		).toHaveLength(500)
		expect(
			exposure
				.visibleTools()
				.find((tool) => tool.type === "function" && tool.function.name === "mcp__searxng__web_search"),
		).toMatchObject({
			function: { parameters: { required: ["query"], properties: { query: { type: "string" } } } },
		})
		expect(names(createRunToolExposure(options).visibleTools())).toEqual(initialTools)
	})

	it.each(["goal_create", "goal_update", "goal_complete"])(
		"does not advertise or execute removed %s",
		async (name) => {
			const exposure = createRunToolExposure({ mcpLease: lease({}), mcpServers: [] })
			expect(inventory(exposure)).not.toContain(name)
			await expect(exposure.execute(name, {})).rejects.toThrow("not available")
		},
	)
	it.each(["write_file", "read_file", "conversation_memory_write"])(
		"rejects async dispatch of %s before executing a memory operation",
		async (name) => {
			const exposure = createRunToolExposure({ mcpLease: lease({}), mcpServers: [] })
			await expect(
				exposure.dispatch!(name, { _execution: { mode: "async" } }, "async", {
					runId: "run",
					workspace: "/tmp",
				}),
			).rejects.toThrow("Execution modes were removed")
		},
	)
	it("routes colliding MCP names through their exact resolved binding", async () => {
		const callTool = vi.spyOn(mcp, "callMCPToolByRawName").mockResolvedValue("mcp file")
		const exposure = createRunToolExposure({
			mcpLease: lease({
				handles: [
					{
						name: "files",
						transport: "stdio",
						tools: [{ name: "read_file", inputSchema: { type: "object", properties: {} } }],
					},
				],
				states: [{ name: "files", status: "available" }],
			}),
			mcpServers: [{ name: "files", command: "server" }],
		})

		await expect(exposure.execute("mcp__files__read_file", {})).resolves.toBe("mcp file")
		expect(callTool).toHaveBeenCalledWith(
			expect.objectContaining({ name: "files" }),
			"read_file",
			{},
			"mcp__files__read_file",
			undefined,
			undefined,
		)
		await expect(exposure.execute("read_file", {})).rejects.not.toThrow(/MCP/)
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

it("retains stable discovery ordering for canonically equivalent Unicode group identifiers", async () => {
	const e = createRunToolExposure({
		mcpLease: lease({}),
		mcpServers: ["é", "é", "Å", "a", "A"].map((group, index) => ({
			name: `unicode${index}`,
			group,
			command: "controlled",
		})),
	})
	result(await e.execute("tools_list", {}))
	names(e.visibleTools())
})
it("preserves denied-tool diagnostics for unknown quoted and Unicode names", async () => {
	const e = createRunToolExposure({
		mcpLease: lease({}),
		mcpServers: [],
		permissionScope: {
			profile: "chat",
			settings: { toolPermissions: { profiles: { chat: { default: "deny", tools: {} } } } },
		},
	})
	for (const name of ['bad"name', "α\nβ"]) {
		await expect(e.execute(name, {})).rejects.toThrow(`Tool "${name}" is denied for Chat.`)
	}
})

it("retains discovery argument validation and equivalent absent group representations", async () => {
	const e = createRunToolExposure({ mcpLease: lease({}), mcpServers: [] })
	for (const args of [
		{ unknown: true },
		{ group: "" },
		{ group: "  " },
		{ group: null },
		{ group: 3 },
		{ group: {} },
		{ group: " files " },
		{ group: undefined },
	]) {
		if (
			(typeof args.group === "string" && args.group.trim()) ||
			(Object.hasOwn(args, "group") && args.group === undefined)
		)
			await e.execute("tools_list", args)
		else await expect(e.execute("tools_list", args)).rejects.toThrow()
	}
})
