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
import { executionEffect } from "$lib/server/core/execution-client"
import { getResolvedMcpTools, type MCPClientHandle } from "$lib/server/integrations/mcp"
import { acquireMcpPool, shutdownPool, type MCPPoolLease } from "$lib/server/integrations/mcp-pool"
import { mcpGenerationIds, mcpQueryAsync } from "$lib/server/integrations/mcp-engine"
import type { MCPServerConfig } from "$lib/types/settings"
import { enableTestCoreEffects, interceptTestCoreEffect, restartTestCoreOwner } from "./test-core-owner"
import { nativeMcpPeer } from "./native-mcp-test-support"

let sessionId: string, peer: Awaited<ReturnType<typeof nativeMcpPeer>>, source: MCPPoolLease
let config: MCPServerConfig, handle: MCPClientHandle
let discover: () => Promise<void>, respond: (name: string) => string | Promise<string>
const restores: (() => void)[] = []
const peers: Awaited<ReturnType<typeof nativeMcpPeer>>[] = [],
	leases: MCPPoolLease[] = []
const schema = { type: "object", properties: { run_id: { type: "string" } } }
function leaseCount() {
	return Object.keys(
		executionEffect<{ state: { leases: Record<string, unknown> } }>("mcp", { op: "state" }).state.leases,
	).length
}
async function connect(
	name = "fixture",
	tools: MCPClientHandle["tools"] = [
		{ name: "read", inputSchema: { type: "object", properties: { count: { type: "number" } } } },
		{ name: "probe", inputSchema: { type: "object" } },
	],
) {
	peer = await nativeMcpPeer(
		name,
		async () => {
			await discover()
			return tools
		},
		(name) => respond(name),
	)
	peers.push(peer)
	config = peer.config
	source = await acquireMcpPool([config])
	leases.push(source)
	handle = source.handles()[0]
}
async function permissions(denied = false) {
	const settings = {
		mcpServers: [config],
		toolPermissions: {
			profiles: { chat: { default: "allow", tools: { mcp__fixture__read: denied ? "deny" : "allow" } } },
		},
	}
	await settingsMutation("write-device", { value: settings })
	return settings
}
async function input() {
	const binding = getResolvedMcpTools([handle]).find((tool) => tool.rawToolName === "read")!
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
	resetTestChatFiles(chatStore())
	sessionId = randomUUID()
	fixtureSession(chatStore(), sessionId)
	chatStore().update(sessionId, (chat) => {
		chat.metadata.meta.advanced_tools_enabled = true
	})
	discover = () => Promise.resolve()
	respond = () => "Original provider result"
	await connect()
	await enableTestCoreEffects(CLARA_DIR)
})
afterEach(async () => {
	interceptTestCoreEffect()
	for (const restore of restores.splice(0)) restore()
	try {
		await stopToolJobs()
		for (const lease of leases.splice(0)) await lease.release()
		await shutdownPool()
		expect(leaseCount()).toBe(0)
	} finally {
		for (const current of peers.splice(0)) await current.close()
		vi.restoreAllMocks()
	}
})

it.each(["pool", "reconnect"])("rechecks native permissions after the recovered MCP %s wait", async (stage) => {
	const request = await input()
	let release!: () => void
	const blocked = new Promise<void>((resolve) => {
		release = resolve
	})
	restores.push(release)
	let reached!: () => void
	const discovering = new Promise<void>((resolve) => {
		reached = resolve
	})
	discover = () => {
		reached()
		return blocked
	}
	if (stage === "pool") {
		delete (request.toolContext as { selectedMcp?: unknown }).selectedMcp
		config = { ...config, headers: { "x-fixture-generation": "new-pool" } }
		await permissions()
	} else {
		// Lose an actual request, then hold the SAME generation's discovery.
		let finishProbe!: () => void
		respond = () =>
			new Promise<string>((resolve) => {
				finishProbe = () => resolve("Probe finished")
			})
		const probe = mcpQueryAsync("call", { generation: handle.generation, name: "probe", args: {} }).catch(
			(error: unknown) => error,
		)
		await vi.waitFor(() => expect(peer.calls.some((call) => call.name === "probe")).toBe(true))
		peer.disconnect()
		expect(await probe).toBeInstanceOf(Error)
		finishProbe()
		respond = () => "Must not execute denied action"
	}
	const waiting = dispatchToolJob(request)
	await discovering
	await permissions(true)
	release()
	const result = await waiting
	expect(result.ok, result.text).toBe(false)
	expect(result.text).toContain("denied")
	expect(peer.calls.filter((call) => call.name === "read")).toEqual([])
	await vi.waitFor(() => expect(leaseCount()).toBe(1))
})

it("keeps the acquired generation and original invocation across Core loss during authorization repair", async () => {
	const request = await input(),
		originalGeneration = handle.generation!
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
	expect(peer.calls).toEqual([])
	expect(leaseCount()).toBe(2)
	expect(
		domainObservations({ lookupCall: `${request.owner.runId}:${request.callId}` }).active[0].mcpHandle,
	).toMatchObject({ generation: originalGeneration })
	const replacement = await nativeMcpPeer("fixture", handle.tools, () => "Wrong replacement result")
	peers.push(replacement)
	const current = await acquireMcpPool([replacement.config])
	leases.push(current)
	await source.release()
	expect(current.handles()[0].generation).not.toBe(originalGeneration)
	expect(mcpGenerationIds().has(originalGeneration)).toBe(true)
	await restartTestCoreOwner()
	expect(existsSync(metadata)).toBe(false)
	expect(peer.calls).toEqual([])
	interceptTestCoreEffect()
	restore()
	expect(await waiting).toMatchObject({ ok: true, text: "Original provider result" })
	expect(peer.calls).toEqual([{ name: "read", args: { count: 3 } }])
	expect(replacement.calls).toEqual([])
	await vi.waitFor(() => expect(mcpGenerationIds().has(originalGeneration)).toBe(false))
})

it("retains an accepted external observation across source loss and actual Core replacement", async () => {
	await connect("sentinel", [{ name: "task_run_get", inputSchema: schema }])
	await settingsMutation("write-device", {
		value: { mcpServers: [config], toolPermissions: { profiles: { chat: { default: "deny" } } } },
	})
	respond = () => '{"id":"original-command","status":"done"}'
	let observedGeneration: unknown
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
			observedGeneration = (pending.mcpHandle as { generation?: string } | undefined)?.generation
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
	expect(peer.calls).toEqual([{ name: "task_run_get", args: { run_id: "original-command" } }])
	expect(
		domainObservations({ lookupCall: `${job.owner.runId}:${job.callId}:poll:original-command` }).active[0],
	).toMatchObject({
		callId: `${job.owner.runId}:${job.callId}:poll:original-command`,
	})
	expect(observedGeneration).toBe(handle.generation)
	expect(leaseCount()).toBeGreaterThan(leases.length)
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
	expect(peer.calls).toEqual([{ name: "task_run_get", args: { run_id: "original-command" } }])
	await vi.waitFor(() => expect(leaseCount()).toBe(leases.length))
})

it("keeps a confirmed external stop through Core loss while awaiting its final outcome", async () => {
	await connect("sentinel", [
		{ name: "task_run_get", inputSchema: schema },
		{ name: "task_run_stop", inputSchema: schema },
	])
	await settingsMutation("write-device", { value: { mcpServers: [config] } })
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
	respond = (name) =>
		name === "task_run_stop"
			? "Stop accepted"
			: JSON.stringify({ id: "original-command", status: ready ? "cancelled" : "running" })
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
	await vi.waitFor(() => expect(peer.calls.some((call) => call.name === "task_run_get")).toBe(true), {
		timeout: 5000,
	})
	const settledCancellation = cancelToolJob(job.id).then(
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
	expect(peer.calls.filter((call) => call.name === "task_run_stop")).toEqual([
		{ name: "task_run_stop", args: { run_id: "original-command" } },
	])
	await vi.waitFor(() => expect(leaseCount()).toBe(leases.length), { timeout: 5000 })
}, 15000)
