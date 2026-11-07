import { randomUUID } from "node:crypto"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { ownerEffect } from "./owner-effects"
import { decodeGoValues } from "$lib/server/core/go-values"
import type { MCPClientHandle } from "$lib/server/integrations/mcp"

const physical = vi.hoisted(() => ({
	handles: [] as MCPClientHandle[],
	ensure: vi.fn(),
	release: vi.fn(),
	acquire: vi.fn(),
	retain: vi.fn(),
	call: vi.fn(),
}))
vi.mock("$lib/server/core/settings", async (original) => ({
	...(await original<typeof import("$lib/server/core/settings")>()),
	loadSettings: () => Promise.resolve({ mcpServers: [{ name: "fixture", command: "controlled" }] }),
}))
vi.mock("$lib/server/integrations/mcp-pool", async (original) => ({
	...(await original<typeof import("$lib/server/integrations/mcp-pool")>()),
	acquireMcpPool: physical.acquire,
	retainMcpGeneration: physical.retain,
}))
vi.mock("$lib/server/integrations/mcp-engine", async (original) => ({
	...(await original<typeof import("$lib/server/integrations/mcp-engine")>()),
	mcpQueryAsync: physical.call,
}))

interface Reply {
	status: string
	receipt?: string
	value?: unknown
	failure?: Record<string, unknown>
}
const retained: { id: string; receipt: string }[] = []
async function request(args: Record<string, unknown>): Promise<Reply> {
	const response = await ownerEffect(
		new Request("http://private/_clara/effects", {
			method: "POST",
			body: JSON.stringify({ action: "jobProvider", userId: "user-1", args }),
		}),
	)
	expect(response.status).toBe(200)
	const reply = (await response.json()) as { value: Record<string, unknown> }
	return decodeGoValues(reply.value) as unknown as Reply
}
async function complete(effect: Record<string, unknown>, id = randomUUID()) {
	const args = {
		command: "start",
		id,
		input: {
			operation: "tool-effect",
			job: { id: "original-job", callId: "original-call", owner: { userId: "user-1", runId: "original-run" } },
			effect,
		},
	}
	await request(args)
	let reply!: Reply
	await vi.waitFor(async () => {
		reply = await request({ command: "status", id })
		expect(reply.status).toBe("done")
	})
	retained.push({ id, receipt: reply.receipt! })
	return { args, reply }
}
beforeEach(() => {
	vi.clearAllMocks()
	physical.handles = []
	physical.ensure.mockResolvedValue(null)
	physical.release.mockResolvedValue(undefined)
	const lease = () => ({
		handles: () => physical.handles,
		ensureConnected: physical.ensure,
		release: physical.release,
	})
	physical.acquire.mockImplementation(() => Promise.resolve(lease()))
	physical.retain.mockImplementation(lease)
})
afterEach(async () => {
	for (const { id, receipt } of retained.splice(0)) await request({ command: "ack", id, receipt })
})

it("retains the selected MCP configuration and returns its current plain handle", async () => {
	const current = {
		name: "fixture",
		id: "reconnected-handle",
		generation: "selected-generation",
		tools: [{ name: "read", inputSchema: {} }],
	}
	physical.handles = [{ name: "unrelated", generation: "other", tools: current.tools }]
	physical.ensure.mockResolvedValue(current)
	const { args, reply } = await complete({
		kind: "mcp-connect",
		selectedMcp: { serverName: "fixture", handle: { ...current, id: "previous-handle" } },
	})
	expect(reply.value).toEqual(current)
	expect(physical.retain).toHaveBeenCalledExactlyOnceWith("selected-generation")
	expect(physical.acquire).not.toHaveBeenCalled()
	expect(physical.ensure).toHaveBeenCalledExactlyOnceWith("fixture", {
		wait: true,
		signal: expect.any(AbortSignal) as AbortSignal,
	})
	expect(physical.release).not.toHaveBeenCalled()
	expect(physical.call).not.toHaveBeenCalled()
	physical.handles = [{ ...current, generation: "subsequent-generation" }]
	physical.call.mockResolvedValue({ text: "Pinned generation", images: [], isError: false })
	await complete({
		kind: "mcp-call",
		selectedMcp: { serverName: "fixture", rawToolName: "read", handle: reply.value },
		args: {},
	})
	expect(physical.call).toHaveBeenCalledWith(
		"call",
		expect.objectContaining({ generation: "selected-generation" }),
		expect.any(AbortSignal),
	)
	expect(physical.release).not.toHaveBeenCalled()
	await request({ command: "ack", id: args.id, receipt: reply.receipt })
	expect(physical.release).toHaveBeenCalledOnce()
})

it("returns a missing selected source without borrowing another server's tool", async () => {
	physical.handles = [{ name: "unrelated", generation: "other", tools: [{ name: "read", inputSchema: {} }] }]
	const { reply } = await complete({
		kind: "mcp-connect",
		selectedMcp: { serverName: "fixture", handle: { generation: "selected-generation" } },
	})
	expect(reply.value).toBeNull()
	expect(physical.release).not.toHaveBeenCalled()
	expect(physical.call).not.toHaveBeenCalled()
})

it("supplies leased raw handles for a canonical job whose binding has not been selected yet", async () => {
	physical.handles = [
		{ name: "first source", generation: "first-generation", tools: [{ name: "raw read", inputSchema: {} }] },
		{ name: "second", generation: "second-generation", tools: [{ name: "read", inputSchema: {} }] },
	]
	const { reply } = await complete({ kind: "mcp-connect", name: "mcp__second__read" })
	expect(reply.value).toEqual({ handles: physical.handles })
	expect(physical.acquire).toHaveBeenCalledWith([{ name: "fixture", command: "controlled" }], {
		waitForInitial: true,
		signal: expect.any(AbortSignal) as AbortSignal,
	})
	expect(physical.ensure).not.toHaveBeenCalled()
	expect(physical.call).not.toHaveBeenCalled()
	expect(physical.release).not.toHaveBeenCalled()
})

it("retains the raw MCP result and exact generation and invocation through a lost reply", async () => {
	const raw = {
		text: "Original raw output",
		images: ["original-image-bytes"],
		isError: false,
		structuredContent: { value: 7 },
	}
	physical.call.mockResolvedValue(raw)
	const effect = {
		kind: "mcp-call",
		selectedMcp: {
			serverName: "fixture",
			rawToolName: "raw read",
			handle: { name: "fixture", generation: "selected-generation" },
		},
		args: { count: 3 },
	}
	const { args, reply } = await complete(effect)
	expect(reply.value).toEqual(raw)
	expect(physical.call).toHaveBeenCalledExactlyOnceWith(
		"call",
		{
			generation: "selected-generation",
			name: "raw read",
			args: effect.args,
			callKey: "original-run:original-call",
		},
		expect.any(AbortSignal),
	)
	expect(await request(args)).toEqual(reply)
	expect(physical.call).toHaveBeenCalledOnce()
	expect(physical.acquire).not.toHaveBeenCalled()
})

it("preserves native timeout and uncertain-outcome facts for Go result shaping", async () => {
	physical.call.mockRejectedValue(
		Object.assign(new Error("Original transport timeout"), {
			timeout: true,
			outcomeUnknown: true,
			reason: "timeout",
		}),
	)
	const { reply } = await complete({
		kind: "mcp-call",
		selectedMcp: { rawToolName: "read", handle: { generation: "original" } },
		args: {},
	})
	expect(reply.failure).toEqual({
		message: "Original transport timeout",
		storage: false,
		timeout: true,
		outcomeUnknown: true,
		reason: "timeout",
	})
})

it("passes the native search fallback request and raw response without adding policy", async () => {
	const raw = { text: "Search result", images: [], isError: false }
	physical.call.mockResolvedValue(raw)
	const effect = {
		kind: "mcp-search",
		args: { query: "onions" },
		cause: "provider unavailable",
		baseURL: "http://controlled/search",
	}
	const { reply } = await complete(effect)
	expect(reply.value).toEqual(raw)
	expect(physical.call).toHaveBeenCalledExactlyOnceWith(
		"search",
		{ args: effect.args, cause: effect.cause, baseURL: effect.baseURL },
		expect.any(AbortSignal),
	)
})
