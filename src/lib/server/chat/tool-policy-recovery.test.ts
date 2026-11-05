import { requestFollowUp } from "./follow-ups"
import corrections from "../../../../packages/conversations/testdata/tool-policy-corrections.json"
import { beforeEach, afterEach, expect, it, vi } from "vitest"
import { execFileSync } from "node:child_process"
import { readFileSync, writeFileSync, renameSync } from "node:fs"
import { resolve } from "node:path"
const fault = vi.hoisted(() => ({ command: "", remaining: 0, calls: 0 }))
vi.mock("./conversation-engine.ts", async (original) => {
	const actual = await original<typeof import("./conversation-engine.ts")>()
	const query = <T>(request: Record<string, unknown>): T => {
		const value = actual.conversationQuery<T>(request)
		if (request.action === "tool-policy" && request.command === fault.command) {
			fault.calls++
			if (fault.remaining-- > 0) {
				killWorker()
				actual.conversationQuery<T>(request)
				throw new Error("Killed worker returned a reply")
			}
		}
		return value
	}
	return { ...actual, conversationQuery: Object.assign(query, { async: actual.conversationQuery.async }) }
})
import { createRunToolExposure } from "./tool-exposure"
import { fixtureSession, testChatFiles } from "./file-test-support"
import * as fileStore from "./file-store"
import { currentUserId, runWithUserContext } from "../core/users"
import { assertToolAllowed, permittedTools, type ToolPermissionScope } from "../tools/permissions"
import { sessionAdvancedToolsEnabled } from "./advanced-tools"
import { markSessionPrivate, unlockSession, lockSession } from "./privacy"
import * as mcp from "../integrations/mcp"
import * as registry from "../tools/registry"
import * as skills from "../instructions/skills"
import * as settingsStore from "../core/settings"
import * as mcpPool from "../integrations/mcp-pool"
import { executeDetachedTool } from "../tools/jobs/backend"
import type { ToolJob } from "../tools/jobs/store"
import type { MCPPoolLease } from "../integrations/mcp-pool"
let files: ReturnType<typeof testChatFiles>
const emptyLease = (): MCPPoolLease => ({
	handles: () => [],
	states: () => [],
	ensureConnected: () => Promise.resolve(null),
	release: () => Promise.resolve(),
})
const exposure = (scope?: ToolPermissionScope, lease = emptyLease()) =>
	createRunToolExposure({ permissionScope: scope, mcpLease: lease, mcpServers: [] })
const names = (e: ReturnType<typeof exposure>) =>
	e.visibleTools().flatMap((t) => (t.type === "function" ? [t.function.name] : []))
function killWorker() {
	const binary = resolve(".bin/conversations")
	const row = execFileSync("ps", ["--ppid", String(process.pid), "-o", "pid=,args="], { encoding: "utf8" })
		.split("\n")
		.find((line) => line.trim().endsWith(binary))
	expect(row).toBeDefined()
	process.kill(Number(row!.trim().split(/\s+/)[0]), "SIGKILL")
}
beforeEach(() => {
	fault.command = ""
	fault.remaining = 0
	fault.calls = 0
	files = testChatFiles()
	fixtureSession(files, "parent")
	vi.spyOn(fileStore, "chatStore").mockReturnValue(files)
})
afterEach(() => {
	vi.restoreAllMocks()
	lockSession("parent", files, false)
})
it("retains used and discovered schemas across a real policy worker kill, while a new run starts fresh", async () => {
	const e = exposure({ profile: "chat", settings: {}, sessionId: "parent" })
	await e.execute("tools_list", { group: "documentation" })
	e.completeStep!(["list_docs"])
	await e.execute("tools_list", { group: "files" })
	const before = names(e)
	expect(before).toContain("list_docs")
	expect(before).toContain("read_file")
	killWorker()
	expect(names(e)).toEqual(before)
	expect(names(exposure())).not.toContain("list_docs")
})
it("retries a lost completion reply without repeating effects or losing retained tools", async () => {
	const e = exposure()
	await e.execute("tools_list", { group: "documentation" })
	fault.command = "complete"
	fault.remaining = 1
	e.completeStep!(["list_docs"])
	expect(fault.calls).toBe(2)
	await e.execute("tools_list", { group: "files" })
	expect(names(e)).toContain("list_docs")
	expect(names(e).filter((n) => n === "list_docs")).toHaveLength(1)
})
it("uses live parent preferences and private grants without leaking across users or worker replacement", () => {
	fixtureSession(files, "worker")
	files.update("parent", (c) => {
		c.metadata.meta.advanced_tools_enabled = true
	})
	files.update("worker", (c) => {
		c.metadata.meta.system = {
			kind: "worker",
			jobId: "fixture",
			ownerUserId: currentUserId(),
			parentSessionId: "parent",
		}
	})
	expect(sessionAdvancedToolsEnabled("worker")).toBe(true)
	markSessionPrivate("parent", "synthetic", files)
	expect(sessionAdvancedToolsEnabled("worker")).toBe(false)
	unlockSession("parent", "synthetic", files)
	expect(sessionAdvancedToolsEnabled("worker")).toBe(true)
	killWorker()
	expect(sessionAdvancedToolsEnabled("worker")).toBe(true)
	expect(runWithUserContext("other-user", () => sessionAdvancedToolsEnabled("worker"))).toBe(false)
	expect(() =>
		assertToolAllowed({ profile: "inner_thought", settings: {}, sessionId: "worker" }, "inner_thought_return"),
	).toThrow("belongs to the parent private session")
	files.update("parent", (c) => {
		c.metadata.meta.advanced_tools_enabled = false
	})
	expect(sessionAdvancedToolsEnabled("worker")).toBe(false)
})
it("preserves known missing storage and resumes after restoration while unrelated policy stays usable", () => {
	files.update("parent", (c) => {
		c.metadata.meta.advanced_tools_enabled = true
	})
	expect(sessionAdvancedToolsEnabled("parent")).toBe(true)
	const path = files.path("parent")
	const before = readFileSync(path)
	renameSync(path, path + ".held")
	expect(sessionAdvancedToolsEnabled("parent")).toBe(false)
	expect(permittedTools({ profile: "chat", settings: {} }, ["read_file"])).toEqual(["read_file"])
	renameSync(path + ".held", path)
	expect(sessionAdvancedToolsEnabled("parent")).toBe(true)
	expect(readFileSync(path)).toEqual(before)
})
it("does not turn damaged headers into a permissive or empty policy result", () => {
	files.update("parent", (c) => {
		c.metadata.meta.advanced_tools_enabled = true
	})
	expect(sessionAdvancedToolsEnabled("parent")).toBe(true)
	const path = files.path("parent"),
		before = readFileSync(path)
	writeFileSync(path, "unreadable canonical header")
	expect(() => sessionAdvancedToolsEnabled("parent")).toThrow()
	expect(readFileSync(path, "utf8")).toBe("unreadable canonical header")
	writeFileSync(path, before)
	expect(sessionAdvancedToolsEnabled("parent")).toBe(true)
})
it("withdraws revoked builtin tools from visibility and execution and honors reauthorization", async () => {
	expect(corrections.revokedBuiltinRemainsAdvertised).toBe(true)
	const scope: ToolPermissionScope = {
		profile: "chat",
		settings: { toolPermissions: { profiles: { chat: { default: "allow", tools: {} } } } },
	}
	const e = exposure(scope)
	await e.execute("tools_list", { group: "files" })
	e.completeStep!(["read_file"])
	expect(names(e)).toContain("read_file")
	scope.settings.toolPermissions!.profiles.chat!.tools.read_file = "deny"
	expect(names(e)).not.toContain("read_file")
	await expect(e.execute("read_file", {})).rejects.toThrow("denied")
	scope.settings.toolPermissions!.profiles.chat!.tools.read_file = "allow"
	expect(names(e)).toContain("read_file")
})
it("rechecks permissions after MCP connection awaits before invoking an external callback", async () => {
	expect(corrections.mcpCallsAfterRevocation).toBe(1)
	const handle: mcp.MCPClientHandle = { name: "fixture", tools: [{ name: "read", inputSchema: { type: "object" } }] }
	let handles = [handle]
	let finish!: (h: mcp.MCPClientHandle) => void
	const lease: MCPPoolLease = {
		...emptyLease(),
		handles: () => handles,
		ensureConnected: () =>
			new Promise((resolve) => {
				finish = resolve
			}),
	}
	const scope: ToolPermissionScope = {
		profile: "chat",
		settings: { toolPermissions: { profiles: { chat: { default: "allow", tools: {} } } } },
	}
	const e = createRunToolExposure({
		permissionScope: scope,
		mcpLease: lease,
		mcpServers: [{ name: "fixture", command: "controlled" }],
	})
	handles = []
	const call = vi.spyOn(mcp, "callMCPToolByRawName").mockResolvedValue("controlled")
	const pending = e.execute("mcp__fixture__read", {})
	expect(finish).toBeDefined()
	scope.settings.toolPermissions!.profiles.chat!.tools.mcp__fixture__read = "deny"
	handles = [handle]
	finish(handle)
	await expect(pending).rejects.toThrow("denied")
	expect(call).not.toHaveBeenCalled()
})
it("finishes a valid discovery when a newly connected source has no matching permitted schemas", async () => {
	const handle: mcp.MCPClientHandle = { name: "fixture", tools: [{ name: "other", inputSchema: { type: "object" } }] }
	let handles: mcp.MCPClientHandle[] = []
	const lease: MCPPoolLease = {
		...emptyLease(),
		handles: () => handles,
		states: () => [{ name: "fixture", status: "available" }],
		ensureConnected: () => {
			handles = [handle]
			return Promise.resolve(handle)
		},
	}
	const e = createRunToolExposure({
		mcpLease: lease,
		mcpServers: [{ name: "fixture", command: "controlled" }],
		permissionScope: {
			profile: "chat",
			settings: {
				toolPermissions: { profiles: { chat: { default: "deny", tools: { mcp__fixture__read: "allow" } } } },
			},
		},
	})
	expect(JSON.parse((await e.execute("tools_list", { group: "mcp:fixture" })) as string)).toMatchObject({
		status: "listed",
		complete: true,
		tools: [],
	})
})

it("never treats a missing worker record as an ordinary private session with parent controls", () => {
	fixtureSession(files, "worker")
	files.update("worker", (c) => {
		c.metadata.meta.system = {
			kind: "worker",
			jobId: "fixture",
			ownerUserId: currentUserId(),
			parentSessionId: "parent",
		}
	})
	const scope: ToolPermissionScope = { profile: "inner_thought", settings: {}, sessionId: "worker" }
	expect(() => assertToolAllowed(scope, "inner_thought_return")).toThrow("belongs to the parent private session")
	const path = files.path("worker")
	renameSync(path, path + ".held")
	try {
		expect(() => assertToolAllowed(scope, "inner_thought_return")).toThrow("metadata is unavailable")
		expect(permittedTools(undefined, ["read_file"])).toEqual(["read_file"])
	} finally {
		renameSync(path + ".held", path)
	}
	expect(() => assertToolAllowed(scope, "inner_thought_return")).toThrow("belongs to the parent private session")
})
it("uses readable metadata despite damaged message history without rewriting the damaged record", () => {
	expect(corrections.freshCatalogWithDamagedHistory.message).toContain("message metadata")
	files.update("parent", (c) => {
		c.metadata.meta.advanced_tools_enabled = true
	})
	const path = files.path("parent"),
		damaged = readFileSync(path, "utf8") + "\n<!-- clara:message -->\n{damaged}\n"
	writeFileSync(path, damaged)
	expect(sessionAdvancedToolsEnabled("parent")).toBe(true)
	expect(
		exposure({ profile: "chat", settings: {}, sessionId: "parent" }).availableDefinitions!().some(
			(t) => t.type === "function" && t.function.name === "read_doc",
		),
	).toBe(true)
	try {
		requestFollowUp("parent", 1, "controlled", 10)
		throw new Error("Damaged follow-up history was accepted")
	} catch (error) {
		expect(error).toMatchObject({ historyError: "parent" })
	}
	expect(readFileSync(path, "utf8")).toBe(damaged)
})

it("retains an accepted job through unavailable authorization metadata and invokes its callback once after recovery", async () => {
	const path = files.path("parent"),
		before = readFileSync(path)
	renameSync(path, path + ".held")
	const invoked = vi.spyOn(registry, "callBuiltinTool").mockResolvedValue("controlled")
	vi.spyOn(skills, "listSkills").mockResolvedValue([])
	const warning = vi.spyOn(console, "warn").mockImplementation(() => undefined)
	const job = {
		name: "inner_thought_return",
		args: {},
		callId: "controlled",
		owner: { profile: "inner_thought", sessionId: "parent", runId: "controlled", userId: currentUserId() },
	} as ToolJob
	const pending = executeDetachedTool(job, new AbortController().signal)
	try {
		await vi.waitFor(() => expect(warning).toHaveBeenCalled())
		expect(invoked).not.toHaveBeenCalled()
	} finally {
		renameSync(path + ".held", path)
	}
	expect(await pending).toBe("controlled")
	expect(invoked).toHaveBeenCalledOnce()
	expect(readFileSync(path)).toEqual(before)
})
it("cancels metadata recovery for an accepted job without invoking its callback", async () => {
	const path = files.path("parent")
	renameSync(path, path + ".held")
	const invoked = vi.spyOn(registry, "callBuiltinTool").mockResolvedValue("controlled")
	const warning = vi.spyOn(console, "warn").mockImplementation(() => undefined)
	const controller = new AbortController(),
		job = {
			name: "inner_thought_return",
			args: {},
			callId: "controlled",
			owner: { profile: "inner_thought", sessionId: "parent", runId: "controlled", userId: currentUserId() },
		} as ToolJob
	const pending = executeDetachedTool(job, controller.signal)
	try {
		await vi.waitFor(() => expect(warning).toHaveBeenCalled())
		controller.abort()
		await expect(pending).rejects.toMatchObject({ name: "AbortError" })
		expect(invoked).not.toHaveBeenCalled()
	} finally {
		renameSync(path + ".held", path)
	}
})
it.each(["pool", "reconnect"])("rechecks a recovered MCP job after its %s wait before invoking it", async (stage) => {
	const settings = await settingsStore.loadSettings()
	settings.mcpServers = [{ name: "fixture", command: "controlled" }]
	settings.toolPermissions = { profiles: { chat: { default: "allow", tools: {} } } }
	vi.spyOn(settingsStore, "loadSettings").mockResolvedValue(settings)
	vi.spyOn(settingsStore, "loadDeviceSettings").mockImplementation(() => settings)
	const handle: mcp.MCPClientHandle = { name: "fixture", tools: [{ name: "read", inputSchema: { type: "object" } }] }
	let handles = stage === "pool" ? [handle] : []
	const revoke = () => {
		settings.toolPermissions!.profiles.chat!.tools.mcp__fixture__read = "deny"
	}
	const release = vi.fn().mockResolvedValue(undefined)
	const lease: MCPPoolLease = {
		...emptyLease(),
		handles: () => handles,
		ensureConnected: () => {
			revoke()
			handles = [handle]
			return Promise.resolve(handle)
		},
		release,
	}
	vi.spyOn(mcpPool, "acquireMcpPool").mockImplementation(() => {
		if (stage === "pool") revoke()
		return Promise.resolve(lease)
	})
	const invoked = vi.spyOn(mcp, "callMCPToolByRawName").mockResolvedValue("controlled")
	const job = {
		name: "mcp__fixture__read",
		args: {},
		callId: "controlled",
		owner: { profile: "chat", sessionId: "parent", runId: "controlled", userId: currentUserId() },
	} as ToolJob
	await expect(executeDetachedTool(job, new AbortController().signal)).rejects.toThrow("denied")
	expect(invoked).not.toHaveBeenCalled()
	expect(release).toHaveBeenCalledOnce()
})
it("rechecks a recovered builtin job after loading skills before invoking it", async () => {
	const settings = await settingsStore.loadSettings()
	settings.toolPermissions = { profiles: { chat: { default: "allow", tools: {} } } }
	vi.spyOn(settingsStore, "loadSettings").mockResolvedValue(settings)
	vi.spyOn(settingsStore, "loadDeviceSettings").mockImplementation(() => settings)
	vi.spyOn(skills, "listSkills").mockImplementation(() => {
		settings.toolPermissions!.profiles.chat!.tools.read_doc = "deny"
		return Promise.resolve([])
	})
	const invoked = vi.spyOn(registry, "callBuiltinTool").mockResolvedValue("controlled")
	const job = {
		name: "read_doc",
		args: {},
		callId: "controlled",
		owner: { profile: "chat", sessionId: "parent", runId: "controlled", userId: currentUserId() },
	} as ToolJob
	await expect(executeDetachedTool(job, new AbortController().signal)).rejects.toThrow("denied")
	expect(invoked).not.toHaveBeenCalled()
})
it("retries a genuinely lost authorization reply before executing a controlled MCP callback once", async () => {
	const handle: mcp.MCPClientHandle = { name: "fixture", tools: [{ name: "read", inputSchema: { type: "object" } }] }
	const lease: MCPPoolLease = { ...emptyLease(), handles: () => [handle] },
		e = exposure(undefined, lease)
	const invoked = vi.spyOn(mcp, "callMCPToolByRawName").mockResolvedValue("controlled")
	fault.command = "authorize"
	fault.remaining = 1
	expect(await e.execute("mcp__fixture__read", {})).toBe("controlled")
	expect(fault.calls).toBeGreaterThanOrEqual(2)
	expect(invoked).toHaveBeenCalledOnce()
})

it("retains invoked MCP families after a disconnected invocation fails and the source later reconnects", async () => {
	const handle: mcp.MCPClientHandle = {
		name: "fixture",
		tools: [
			{ name: "read", inputSchema: { type: "object" } },
			{ name: "other", inputSchema: { type: "object" } },
		],
	}
	let handles = [handle]
	const lease: MCPPoolLease = {
		...emptyLease(),
		handles: () => handles,
		ensureConnected: () => Promise.reject(new Error("controlled offline")),
	}
	const e = exposure(undefined, lease)
	await e.execute("tools_list", { group: "mcp:fixture" })
	handles = []
	const invoked = vi.spyOn(mcp, "callMCPToolByRawName").mockResolvedValue("controlled")
	await expect(e.execute("mcp__fixture__read", {})).rejects.toThrow("controlled offline")
	e.completeStep!(["mcp__fixture__read"])
	await e.execute("tools_list", { group: "files" })
	expect(names(e)).not.toContain("mcp__fixture__read")
	handles = [handle]
	expect(names(e)).toContain("mcp__fixture__read")
	expect(names(e)).toContain("mcp__fixture__other")
	expect(invoked).not.toHaveBeenCalled()
})
