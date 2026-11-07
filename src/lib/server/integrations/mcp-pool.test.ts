import { createServer } from "node:http"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { acquireMcpPool, retainMcpGeneration, shutdownPool } from "./mcp-pool"
import { mcpQueryAsync } from "./mcp-engine"
import { callMCPToolByRawName } from "./mcp"

let server: ReturnType<typeof createServer>,
	url: string,
	lists: number,
	calls: number,
	failures: number,
	dropCall: boolean
let callSources: unknown[]
let gate: Promise<void> | undefined, open: (() => void) | undefined
function block() {
	gate = new Promise<void>((resolve) => {
		open = resolve
	})
}
beforeEach(async () => {
	await shutdownPool()
	lists = 0
	calls = 0
	callSources = []
	failures = 0
	dropCall = false
	gate = undefined
	open = undefined
	server = createServer((request, response) => {
		void (async () => {
			if (request.url === "/tools") {
				lists++
				await gate
				if (failures-- > 0) {
					response.statusCode = 401
					response.end("fixture authentication failed")
					return
				}
				response.setHeader("content-type", "application/json")
				response.end(JSON.stringify({ tools: [{ name: "echo", inputSchema: { type: "object" } }] }))
				return
			}
			if (request.url === "/call") {
				calls++
				callSources.push(request.headers["x-fixture-connection"])
				if (dropCall) {
					request.socket.destroy()
					return
				}
				response.end(JSON.stringify({ content: [{ type: "text", text: "Completed" }] }))
				return
			}
			response.statusCode = 404
			response.end("{}")
		})().catch((error: unknown) => response.destroy(error instanceof Error ? error : new Error(String(error))))
	})
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
	const address = server.address()
	if (!address || typeof address === "string") throw new Error("Missing fixture address")
	url = `http://127.0.0.1:${address.port}`
})
afterEach(async () => {
	open?.()
	await shutdownPool()
	server.closeAllConnections()
	await new Promise<void>((resolve) => server.close(() => resolve()))
})
const config = () => ({ name: "fixture", transport: "http-adapter" as const, url })

describe("native shared MCP pool", () => {
	it("reuses connections for metadata changes and keeps identity across leases", async () => {
		const first = await acquireMcpPool([{ ...config(), title: "Original" }])
		const second = await acquireMcpPool([{ ...config(), title: "Changed" }])
		expect(lists).toBe(1)
		expect(first.handles()[0]).toBe(second.handles()[0])
		expect(second.handles()[0].title).toBe("Original")
		await first.release()
		expect(second.handles()).toHaveLength(1)
		await second.release()
	})
	it("replaces operational changes and retains an old connection until its last lease releases", async () => {
		const first = await acquireMcpPool([config()]),
			second = await acquireMcpPool([config()])
		const previous = first.handles()[0]
		const third = await acquireMcpPool([{ ...config(), url: url + "/changed" }])
		expect(third.handles()[0]).not.toBe(previous)
		expect(lists).toBe(2)
		await first.release()
		expect(second.handles()[0]).toBe(previous)
		await expect(callMCPToolByRawName(previous, "echo", {})).resolves.toBe("Completed")
		await second.release()
		expect(second.handles()).toHaveLength(0)
		await expect(callMCPToolByRawName(previous, "echo", {})).rejects.toThrow("reconnecting")
		await third.release()
	})
	it("pins the selected configuration after settings change and the original caller releases", async () => {
		const source = await acquireMcpPool([{ ...config(), headers: { "X-Fixture-Connection": "original" } }])
		const selected = source.handles()[0]
		const current = await acquireMcpPool([{ ...config(), headers: { "X-Fixture-Connection": "replacement" } }])
		const invocation = retainMcpGeneration(selected.generation!)
		try {
			await source.release()
			expect(current.handles()[0].generation).not.toBe(selected.generation)
			expect(invocation.handles()[0]).toBe(selected)
			const connected = await invocation.ensureConnected("fixture", { wait: true })
			expect(connected?.generation).toBe(selected.generation)
			await expect(
				mcpQueryAsync("call", { generation: connected!.generation, name: "echo", args: {} }),
			).resolves.toMatchObject({ text: "Completed" })
			expect(callSources).toEqual(["original"])
			await invocation.release()
			expect(() => retainMcpGeneration(selected.generation!)).toThrow("Selected MCP connection is unavailable")
			await mcpQueryAsync("call", { generation: current.handles()[0].generation, name: "echo", args: {} })
			expect(callSources).toEqual(["original", "replacement"])
		} finally {
			await invocation.release()
			await source.release()
			await current.release()
		}
	})
	it("keeps failures visible without secrets and retries on explicit exploration", async () => {
		failures = 2
		const lease = await acquireMcpPool([config()])
		expect(lease.states()).toEqual([
			expect.objectContaining({ name: "fixture", status: "unavailable", reason: "authentication_failed" }),
		])
		await expect(lease.ensureConnected("fixture")).resolves.toBeNull()
		await expect(lease.ensureConnected("fixture")).resolves.toMatchObject({ name: "fixture" })
		expect(lists).toBe(3)
		expect(lease.states()[0].status).toBe("available")
		await lease.release()
	})
	it("coalesces simultaneous retries", async () => {
		failures = 1
		const lease = await acquireMcpPool([config()])
		block()
		const first = lease.ensureConnected("fixture"),
			second = lease.ensureConnected("fixture")
		await vi.waitFor(() => expect(lists).toBe(2))
		open?.()
		expect(await first).toBe(await second)
		expect(lists).toBe(2)
		await lease.release()
	})
	it("returns immediately when requested while the shared connection continues", async () => {
		block()
		const lease = await acquireMcpPool([config()], { waitForInitial: false })
		expect(lease.handles()).toEqual([])
		expect(lease.states()[0].status).toBe("connecting")
		open?.()
		await vi.waitFor(() => expect(lease.handles()).toHaveLength(1))
		await lease.release()
	})
	it.each(["abort", "timeout"] as const)("stops %s waiting without cancelling a shared connection", async (mode) => {
		block()
		const lease = await acquireMcpPool([config()], { waitForInitial: false })
		const controller = new AbortController()
		const waiting = lease.ensureConnected("fixture", {
			signal: controller.signal,
			...(mode === "timeout" ? { timeoutMs: 5 } : {}),
		})
		if (mode === "abort") controller.abort()
		await expect(waiting).resolves.toBeNull()
		expect(lease.handles()).toHaveLength(0)
		open?.()
		await vi.waitFor(() => expect(lease.handles()).toHaveLength(1))
		expect(lists).toBe(1)
		await lease.release()
	})
	it("recovers a failed connection without another acquisition or replaying a call", async () => {
		const lease = await acquireMcpPool([config()]),
			original = lease.handles()[0]
		dropCall = true
		await expect(callMCPToolByRawName(original, "echo", {})).rejects.toMatchObject({ outcomeUnknown: true })
		expect(calls).toBe(1)
		await vi.waitFor(() => expect(lease.handles()[0]).toBeDefined(), { timeout: 3000 })
		expect(lease.handles()[0]).not.toBe(original)
		expect(lists).toBe(2)
		expect(calls).toBe(1)
		dropCall = false
		await expect(callMCPToolByRawName(lease.handles()[0], "echo", {})).resolves.toBe("Completed")
		expect(calls).toBe(2)
		await lease.release()
	})
	it("shuts down current and retired generations without adding process lifecycle handlers", async () => {
		const listeners = process.listenerCount("exit")
		const first = await acquireMcpPool([config()])
		const second = await acquireMcpPool([{ ...config(), url: url + "/changed" }])
		await shutdownPool()
		expect(first.handles()).toHaveLength(0)
		expect(second.handles()).toHaveLength(0)
		expect(process.listenerCount("exit")).toBe(listeners)
		await first.release()
		await second.release()
	})
})
