import { randomUUID } from "node:crypto"
import { existsSync, renameSync } from "node:fs"
import { join } from "node:path"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { CLARA_DIR } from "$lib/server/core/paths"
import { settingsMutation } from "$lib/server/core/settings-engine"
import { chatStore } from "$lib/server/chat/file-store"
import { fixtureSession, resetTestChatFiles } from "$lib/server/chat/file-test-support"
import { cancelToolJob, dispatchToolJob, stopToolJobs, waitForToolJob } from "$lib/server/tools/jobs/service"
import { getToolJobStore } from "$lib/server/tools/jobs/runtime-store"
import { domainObservations } from "$lib/server/core/domain-client"
import { getResolvedMcpTools, type MCPClientHandle } from "$lib/server/integrations/mcp"
import { enableTestCoreEffects, interceptTestCoreEffect, restartTestCoreOwner } from "./test-core-owner"

const physical = vi.hoisted(() => ({
	acquire: vi.fn(),
	retain: vi.fn(),
	ensure: vi.fn(),
	release: vi.fn(),
	call: vi.fn(),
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

const handle: MCPClientHandle = {
	name: "fixture",
	generation: "original-generation",
	tools: [{ name: "read", inputSchema: { type: "object", properties: { count: { type: "number" } } } }],
}
let sessionId: string
let handles: MCPClientHandle[]
const restores: (() => void)[] = []
async function permissions(denied = false) {
	const settings = {
		mcpServers: [{ name: "fixture", command: "controlled" }],
		toolPermissions: {
			profiles: { chat: { default: "allow", tools: { mcp__fixture__read: denied ? "deny" : "allow" } } },
		},
	}
	await settingsMutation("write-device", { value: settings })
	return settings
}
async function input() {
	const binding = getResolvedMcpTools([handle])[0]
	return {
		name: binding.name,
		args: { count: "3" },
		callId: randomUUID(),
		owner: {
			userId: "user-1",
			sessionId,
			runId: randomUUID(),
			profile: "chat" as const,
			workspace: join(CLARA_DIR, "users/user-1"),
		},
		resources: [],
		dependencies: [],
		toolContext: {
			permissionScope: { profile: "chat", sessionId, settings: await permissions() },
			selectedMcp: { serverName: "fixture", rawToolName: "read", handle, definition: binding.definition },
		},
	}
}
beforeEach(async () => {
	vi.clearAllMocks()
	resetTestChatFiles(chatStore())
	sessionId = randomUUID()
	fixtureSession(chatStore(), sessionId)
	chatStore().update(sessionId, (chat) => {
		chat.metadata.meta.advanced_tools_enabled = true
	})
	handles = [handle]
	physical.release.mockResolvedValue(undefined)
	physical.ensure.mockResolvedValue(handle)
	const lease = () => ({ handles: () => handles, ensureConnected: physical.ensure, release: physical.release })
	physical.acquire.mockImplementation(() => Promise.resolve(lease()))
	physical.retain.mockImplementation(lease)
	physical.call.mockResolvedValue({ text: "Original provider result", images: [], isError: false })
	await enableTestCoreEffects(CLARA_DIR)
})
afterEach(async () => {
	interceptTestCoreEffect()
	for (const restore of restores.splice(0)) restore()
	await stopToolJobs()
	vi.restoreAllMocks()
})

it.each(["pool", "reconnect"])("rechecks native permissions after the recovered MCP %s wait", async (stage) => {
	const request = await input()
	const lease = { handles: () => handles, ensureConnected: physical.ensure, release: physical.release }
	if (stage === "pool") {
		// Queued calls discover current settings; selected calls retain their
		// original generation and may await only its own reconnect.
		delete (request.toolContext as { selectedMcp?: unknown }).selectedMcp
		physical.acquire.mockImplementation(async () => {
			await permissions(true)
			return lease
		})
	} else {
		handles = []
		physical.ensure.mockImplementation(async () => {
			await permissions(true)
			handles = [handle]
			return handle
		})
	}
	const result = await dispatchToolJob(request)
	expect(result.ok, result.text).toBe(false)
	expect(result.text).toContain("denied")
	expect(physical.call).not.toHaveBeenCalled()
	await vi.waitFor(() => expect(physical.release).toHaveBeenCalledOnce(), { timeout: 5000 })
})

it("keeps the acquired generation and original invocation across Core loss during authorization repair", async () => {
	const request = await input()
	const metadata = chatStore().path(sessionId)
	let held = false
	const restore = () => {
		if (held) {
			renameSync(metadata + ".held", metadata)
			held = false
		}
	}
	restores.push(restore)
	interceptTestCoreEffect((call) => {
		const pending = (call.args as { pending?: Record<string, unknown> } | undefined)?.pending
		if (!held && call.action === "domainObservations" && pending?.stage === "mcp-ready") {
			renameSync(metadata, metadata + ".held")
			held = true
		}
		return Promise.resolve()
	})
	const waiting = dispatchToolJob(request)
	await vi.waitFor(() => expect(held).toBe(true), { timeout: 5000 })
	expect(physical.retain).toHaveBeenCalledExactlyOnceWith("original-generation")
	expect(physical.acquire).not.toHaveBeenCalled()
	expect(physical.call).not.toHaveBeenCalled()
	expect(physical.release).not.toHaveBeenCalled()
	handles = [{ ...handle, generation: "newer-unrelated-generation" }]
	await restartTestCoreOwner()
	expect(existsSync(metadata)).toBe(false)
	expect(physical.call).not.toHaveBeenCalled()
	interceptTestCoreEffect()
	restore()
	expect(await waiting).toMatchObject({ ok: true, text: "Original provider result" })
	expect(physical.retain).toHaveBeenCalledExactlyOnceWith("original-generation")
	expect(physical.acquire).not.toHaveBeenCalled()
	expect(physical.call).toHaveBeenCalledExactlyOnceWith(
		"call",
		{
			generation: "original-generation",
			name: "read",
			args: { count: 3 },
			callKey: `${request.owner.runId}:${request.callId}`,
		},
		expect.any(AbortSignal),
	)
	await vi.waitFor(() => expect(physical.release).toHaveBeenCalledOnce(), { timeout: 5000 })
})

it("retains an accepted external observation across source loss and actual Core replacement", async () => {
	handles = [
		{
			name: "sentinel",
			generation: "accepted-observer-generation",
			tools: [
				{ name: "task_run_get", inputSchema: { type: "object", properties: { run_id: { type: "string" } } } },
			],
		},
	]
	await settingsMutation("write-device", {
		value: {
			mcpServers: [{ name: "sentinel", command: "controlled" }],
			toolPermissions: { profiles: { chat: { default: "deny" } } },
		},
	})
	const store = getToolJobStore()
	const job = store.create({
		name: "mcp__sentinel__task_runs_enqueue",
		args: { instruction: "Already accepted action" },
		callId: randomUUID(),
		owner: { userId: "user-1", sessionId, runId: randomUUID(), profile: "chat", workspace: "/tmp" },
		resources: [],
		dependencies: [],
	})
	store.claim(job.id)
	store.pending(job.id, [{ kind: "sentinel_run", id: "original-command" }], {
		ok: true,
		text: "Accepted",
		data: { accepted: true },
	})
	physical.call.mockResolvedValue({ text: '{"id":"original-command","status":"done"}', images: [], isError: false })
	const metadata = chatStore().path(sessionId)
	let held = false
	const restore = () => {
		if (held) {
			renameSync(metadata + ".held", metadata)
			held = false
		}
	}
	restores.push(restore)
	interceptTestCoreEffect((call) => {
		const pending = (call.args as { pending?: Record<string, unknown> } | undefined)?.pending
		if (!held && call.action === "domainObservations" && pending?.stage === "mcp-result") {
			renameSync(metadata, metadata + ".held")
			held = true
		}
		return Promise.resolve()
	})
	const waiting = waitForToolJob(job.id)
	await vi.waitFor(
		() => {
			const checkpoint = domainObservations().conversation as
				{ jobs?: Record<string, { outcomes?: Record<string, unknown> }> } | undefined
			expect(checkpoint?.jobs?.[store.root]?.outcomes?.[job.id]).toBeDefined()
		},
		{ timeout: 5000 },
	)
	expect(physical.call).toHaveBeenCalledOnce()
	expect(physical.release).not.toHaveBeenCalled()
	await restartTestCoreOwner()
	expect(existsSync(metadata)).toBe(false)
	interceptTestCoreEffect()
	restore()
	expect(await waiting).toEqual({
		ok: true,
		text: "External tool execution completed.",
		data: {
			accepted: true,
			outcomes: [{ id: "original-command", status: "done" }],
			command: { id: "original-command", status: "done" },
			external: [{ kind: "sentinel_run", id: "original-command" }],
		},
	})
	expect(physical.call).toHaveBeenCalledExactlyOnceWith(
		"call",
		{
			generation: "accepted-observer-generation",
			name: "task_run_get",
			args: { run_id: "original-command" },
			callKey: `${job.owner.runId}:${job.callId}:poll:original-command`,
		},
		expect.any(AbortSignal),
	)
	await vi.waitFor(() => expect(physical.release).toHaveBeenCalledOnce(), { timeout: 5000 })
})

it("keeps a confirmed external stop through Core loss while awaiting its final outcome", async () => {
	const schema = { type: "object", properties: { run_id: { type: "string" } } }
	handles = [
		{
			name: "sentinel",
			generation: "original-generation",
			tools: [
				{ name: "task_run_get", inputSchema: schema },
				{ name: "task_run_stop", inputSchema: schema },
			],
		},
	]
	await settingsMutation("write-device", { value: { mcpServers: [{ name: "sentinel", command: "controlled" }] } })
	const store = getToolJobStore()
	const job = store.create({
		name: "mcp__sentinel__task_runs_enqueue",
		args: {},
		callId: randomUUID(),
		owner: { userId: "user-1", sessionId, runId: randomUUID(), profile: "chat", workspace: "/tmp" },
		resources: [],
		dependencies: [],
	})
	store.claim(job.id)
	store.pending(job.id, [{ kind: "sentinel_run", id: "original-command" }], { ok: true, text: "Accepted" })
	let ready = false
	physical.call.mockImplementation((_operation: unknown, fields: { name: string }) =>
		Promise.resolve({
			text:
				fields.name === "task_run_stop"
					? "Stop accepted"
					: JSON.stringify({ id: "original-command", status: ready ? "cancelled" : "running" }),
			images: [],
			isError: false,
		}),
	)
	let release!: () => void
	const held = new Promise<void>((resolve) => {
		release = resolve
	})
	restores.push(release)
	let paused = false
	interceptTestCoreEffect((call) => {
		const pending = (call.args as { pending?: Record<string, unknown> } | undefined)?.pending
		const origin = pending?.toolInvocation as { name?: string } | undefined
		if (
			!paused &&
			call.action === "domainObservations" &&
			pending?.stage === "mcp-result" &&
			origin?.name === "mcp__sentinel__task_run_stop"
		) {
			paused = true
			return held
		}
		return Promise.resolve()
	})
	const waiting = waitForToolJob(job.id)
	await vi.waitFor(
		() =>
			expect(
				physical.call.mock.calls.some(([, fields]) => (fields as { name: string }).name === "task_run_get"),
			).toBe(true),
		{ timeout: 5000 },
	)
	const cancellation = cancelToolJob(job.id)
	const settledCancellation = cancellation.then(
		(value) => ({ value }),
		(error: unknown) => ({ error }),
	)
	await vi.waitFor(() => expect(paused).toBe(true), { timeout: 5000 })
	await restartTestCoreOwner()
	interceptTestCoreEffect()
	ready = true
	release()
	expect(await settledCancellation).not.toHaveProperty("error")
	expect(await waiting).toMatchObject({ ok: false, data: { command: { status: "cancelled" } } })
	expect(
		physical.call.mock.calls.filter(([, fields]) => (fields as { name: string }).name === "task_run_stop"),
	).toHaveLength(1)
	await vi.waitFor(
		() =>
			expect(physical.release).toHaveBeenCalledTimes(
				physical.acquire.mock.calls.length + physical.retain.mock.calls.length,
			),
		{
			timeout: 5000,
		},
	)
}, 15000)
