import { randomUUID } from "node:crypto"
import { join } from "node:path"
import { createServer, type Server } from "node:http"
import { afterEach, expect, it, vi } from "vitest"
import { acquireMcpPool, retainMcpGeneration, shutdownPool } from "$lib/server/integrations/mcp-pool"
import { decodeGoValues } from "$lib/server/core/go-values"
import { jobProviderEffect } from "./job-effects"
import { getResolvedMcpTools, type MCPClientHandle } from "$lib/server/integrations/mcp"
import { mcpGenerationIds } from "$lib/server/integrations/mcp-engine"
import { CLARA_DIR } from "$lib/server/core/paths"
import { callBuiltinTool, callTool, acknowledgeTool, type ToolContext } from "$lib/server/tools/registry"
import { invokeNativeTool, acknowledgeNativeTool, stopToolJobs } from "$lib/server/tools/jobs/service"
import { enableTestCoreEffects, restartTestCoreOwner } from "./test-core-owner"

const settings = vi.hoisted(() => ({
	value: { mcpServers: [] as { name: string; transport: "http-adapter"; url: string }[] },
}))
vi.mock("$lib/server/core/settings", async (original) => ({
	...(await original<typeof import("$lib/server/core/settings")>()),
	loadSettings: () => Promise.resolve(settings.value),
}))
const servers: Server[] = []
const receipts: { id: string; receipt?: string }[] = []
interface Reply<T = unknown> {
	status: string
	receipt?: string
	value?: T
	failure?: { message: string }
}
async function request(args: Record<string, unknown>): Promise<Reply> {
	return decodeGoValues(await jobProviderEffect(args)) as unknown as Reply
}
async function fixture(label: string) {
	let calls = 0,
		lists = 0
	const server = createServer((req, res) => {
		res.setHeader("content-type", "application/json")
		if (req.url === "/tools") {
			lists++
			res.end(JSON.stringify({ tools: [{ name: "echo", inputSchema: { type: "object" } }] }))
			return
		}
		if (req.url === "/call") {
			calls++
			res.end(JSON.stringify({ content: [{ type: "text", text: label }] }))
			return
		}
		res.statusCode = 404
		res.end("{}")
	})
	servers.push(server)
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
	const address = server.address()
	if (!address || typeof address === "string") throw Error("Missing fixture address")
	return {
		config: { name: "fixture", transport: "http-adapter" as const, url: `http://127.0.0.1:${address.port}` },
		calls: () => calls,
		lists: () => lists,
	}
}
async function complete<T = unknown>(effect: Record<string, unknown>) {
	const id = randomUUID()
	const args = {
		command: "start",
		id,
		input: {
			operation: "tool-effect",
			job: { id: "original-job", callId: "original-call", owner: { userId: "user-1", runId: "original-run" } },
			effect,
		},
	}
	const retained = { id, receipt: undefined as string | undefined }
	receipts.push(retained)
	await request(args)
	let reply!: Reply<T>
	await vi.waitFor(async () => {
		reply = (await request({ command: "status", id })) as Reply<T>
		expect(reply.status).toBe("done")
	})
	retained.receipt = reply.receipt
	return { args, reply }
}
afterEach(async () => {
	await stopToolJobs()
	for (const retained of receipts.splice(0)) {
		let reply = await request({ command: "status", id: retained.id })
		if (reply.status === "running") {
			await request({ command: "cancel", id: retained.id })
			await vi.waitFor(async () => {
				reply = await request({ command: "status", id: retained.id })
				expect(reply.status).toBe("done")
			})
		}
		if (reply.status === "done") await request({ command: "ack", id: retained.id, receipt: reply.receipt })
	}
	await shutdownPool()
	for (const server of servers.splice(0)) {
		server.closeAllConnections()
		await new Promise<void>((resolve) => server.close(() => resolve()))
	}
})
it("retains the selected real connection through changed settings, caller release and lost raw replies", async () => {
	const original = await fixture("Original result"),
		replacement = await fixture("Replacement result")
	const source = await acquireMcpPool([original.config])
	const selected = source.handles()[0]
	settings.value = { mcpServers: [replacement.config] }
	const effect = {
		kind: "mcp-connect",
		selectedMcp: { serverName: "fixture", rawToolName: "echo", handle: selected },
	}
	const connected = await complete<MCPClientHandle>(effect)
	expect(connected.reply.failure).toBeUndefined()
	expect(connected.reply.value!.generation).toBe(selected.generation)
	expect(replacement.lists()).toBe(0)
	await source.release()
	expect(await request(connected.args)).toEqual(connected.reply)
	const call = await complete({
		kind: "mcp-call",
		selectedMcp: { serverName: "fixture", rawToolName: "echo", handle: connected.reply.value },
		args: {},
	})
	expect(call.reply.value).toMatchObject({ text: "Original result" })
	expect(original.calls()).toBe(1)
	expect(replacement.calls()).toBe(0)
	expect(await request(call.args)).toEqual(call.reply)
	expect(original.calls()).toBe(1)
	const queued = await complete<{ handles: MCPClientHandle[] }>({ kind: "mcp-connect", name: "mcp__fixture__echo" })
	expect(queued.reply.value!.handles).toHaveLength(1)
	// Installing new settings retires the original configuration, whose selected
	// borrower still owns it until its explicit acknowledgement.
	expect(await request(call.args)).toEqual(call.reply)
	await request({ command: "ack", id: connected.args.id, receipt: connected.reply.receipt })
	expect(() => retainMcpGeneration(selected.generation!)).toThrow("Selected MCP connection is unavailable")
	const queuedCall = await complete({
		kind: "mcp-call",
		selectedMcp: { serverName: "fixture", rawToolName: "echo", handle: queued.reply.value!.handles[0] },
		args: {},
	})
	expect(queuedCall.reply.value).toMatchObject({ text: "Replacement result" })
	expect(replacement.calls()).toBe(1)
})
it("fails an unavailable selected generation without borrowing the replacement configuration", async () => {
	const original = await fixture("Original result"),
		replacement = await fixture("Replacement result")
	const source = await acquireMcpPool([original.config])
	const selected = source.handles()[0]
	const newSource = await acquireMcpPool([replacement.config])
	await source.release()
	settings.value = { mcpServers: [replacement.config] }
	const { reply } = await complete({
		kind: "mcp-connect",
		selectedMcp: { serverName: "fixture", rawToolName: "echo", handle: selected },
	})
	expect(reply.failure?.message).toBe("Selected MCP connection is unavailable")
	expect(reply.value).toBeUndefined()
	expect(original.calls()).toBe(0)
	expect(replacement.calls()).toBe(0)
	await newSource.release()
})

it("rejects an incomplete selected binding without discovering replacement tools", async () => {
	const replacement = await fixture("Replacement result")
	settings.value = { mcpServers: [replacement.config] }
	const { reply } = await complete({ kind: "mcp-connect", selectedMcp: { serverName: "fixture" } })
	expect(reply.failure?.message).toBe("Selected MCP connection is unavailable")
	expect(reply.value).toBeUndefined()
	expect(replacement.lists()).toBe(0)
	expect(replacement.calls()).toBe(0)
})

it("keeps the real selected lease and raw result through actual Core loss until caller publication", async () => {
	const original = await fixture("Original native result"),
		replacement = await fixture("Replacement result")
	const source = await acquireMcpPool([original.config])
	const handle = source.handles()[0]
	const binding = getResolvedMcpTools([handle])[0]
	settings.value = { mcpServers: [replacement.config] }
	await enableTestCoreEffects(CLARA_DIR)
	const input = {
		name: binding.name,
		args: {},
		callId: randomUUID(),
		owner: { userId: "user-1", runId: randomUUID(), workspace: join(CLARA_DIR, "users/user-1") },
		resources: [],
		dependencies: [],
		toolContext: {
			selectedMcp: { serverName: "fixture", rawToolName: "echo", handle, definition: binding.definition },
		},
	}
	let current: Awaited<ReturnType<typeof acquireMcpPool>> | undefined
	let captured = false,
		published = false
	try {
		const result = await invokeNativeTool(input)
		captured = true
		expect(result).toBe("Original native result")
		await source.release()
		current = await acquireMcpPool([replacement.config])
		expect(mcpGenerationIds().has(handle.generation!)).toBe(true)
		await restartTestCoreOwner()
		expect(await invokeNativeTool(input)).toBe("Original native result")
		expect(original.calls()).toBe(1)
		expect(replacement.calls()).toBe(0)
		expect(mcpGenerationIds().has(handle.generation!)).toBe(true)
		// The receiving caller has now captured the result; only this explicit
		// publication acknowledgement can retire its original connection lease.
		await acknowledgeNativeTool(input)
		published = true
		await vi.waitFor(() => expect(mcpGenerationIds().has(handle.generation!)).toBe(false))
		expect(() => retainMcpGeneration(handle.generation!)).toThrow("Selected MCP connection is unavailable")
		expect(current.handles()).toHaveLength(1)
	} finally {
		if (captured && !published) await acknowledgeNativeTool(input)
		await current?.release()
		await source.release()
	}
})

it("resolves a raw MCP alias before admitting its canonical invocation under the same caller identity", async () => {
	const original = await fixture("Canonical alias result")
	const source = await acquireMcpPool([original.config])
	settings.value = { mcpServers: [original.config] }
	await enableTestCoreEffects(CLARA_DIR)
	const context: ToolContext = {
		invocation: {
			callId: randomUUID(),
			owner: { userId: "user-1", runId: randomUUID(), workspace: join(CLARA_DIR, "users/user-1") },
		},
		publications: [],
	}
	try {
		expect(await callBuiltinTool("echo", {}, context)).toBeNull()
		expect(context.publications).toHaveLength(0)
		expect(await callTool("echo", {}, context, source.handles())).toBe("Canonical alias result")
		expect(context.publications).toHaveLength(1)
		expect(context.publications![0].name).toBe("mcp__fixture__echo")
		expect(original.calls()).toBe(1)
	} finally {
		for (const publication of context.publications!) await acknowledgeTool(publication)
		await source.release()
	}
})
