import { beforeEach, describe, expect, it, vi } from "vitest"
import type { MCPServerConfig } from "$lib/types/settings"
import type { MCPClientHandle } from "./mcp"

const connectMock = vi.hoisted(() => vi.fn())
const disconnectMock = vi.hoisted(() => vi.fn())

vi.mock("./mcp", () => ({
	connectMCPServer: connectMock,
	disconnectMCPServer: disconnectMock,
}))

import { __resetPoolForTests, acquireMcpPool, shutdownPool } from "./mcp-pool"

function handle(name: string, tag = name): MCPClientHandle {
	return { name, title: tag, client: {} as MCPClientHandle["client"], tools: [] }
}

beforeEach(async () => {
	await __resetPoolForTests()
	connectMock.mockReset()
	disconnectMock.mockReset()
	disconnectMock.mockResolvedValue(undefined)
})

describe("per-server MCP pool", () => {
	it("reuses a connection when only discovery metadata changes", async () => {
		connectMock.mockImplementation((config: MCPServerConfig) => Promise.resolve(handle(config.name)))
		const first = await acquireMcpPool([{ name: "search", command: "server", title: "Search" }])
		const second = await acquireMcpPool([
			{ name: "search", command: "server", title: "Web Search", description: "Find current pages" },
		])

		expect(connectMock).toHaveBeenCalledTimes(1)
		expect(second.handles()[0]).toBe(first.handles()[0])

		await first.release()
		await second.release()
	})

	it("treats omitted and explicit stdio transport as the same operation", async () => {
		connectMock.mockImplementation((config: MCPServerConfig) => Promise.resolve(handle(config.name)))
		const first = await acquireMcpPool([{ name: "files", command: "server" }])
		const second = await acquireMcpPool([{ name: "files", title: "Files", transport: "stdio", command: "server" }])

		expect(connectMock).toHaveBeenCalledTimes(1)
		expect(second.handles()[0]).toBe(first.handles()[0])
		await first.release()
		await second.release()
	})

	it("replaces only the operationally changed server and drains the old generation", async () => {
		connectMock.mockImplementation((config: MCPServerConfig) =>
			Promise.resolve(handle(config.name, config.command)),
		)
		const first = await acquireMcpPool([
			{ name: "search", command: "v1" },
			{ name: "files", command: "stable" },
		])
		const oldSearch = first.handles().find((candidate) => candidate.name === "search")!
		const stableFiles = first.handles().find((candidate) => candidate.name === "files")!
		const second = await acquireMcpPool([
			{ name: "search", command: "v2" },
			{ name: "files", command: "stable" },
		])

		expect(connectMock).toHaveBeenCalledTimes(3)
		expect(second.handles().find((candidate) => candidate.name === "files")).toBe(stableFiles)
		expect(second.handles().find((candidate) => candidate.name === "search")).not.toBe(oldSearch)
		expect(disconnectMock).not.toHaveBeenCalledWith(oldSearch)

		await first.release()
		expect(disconnectMock).toHaveBeenCalledWith(oldSearch)
		await second.release()
	})

	it("keeps unavailable servers visible and retries on every exploration", async () => {
		connectMock
			.mockRejectedValueOnce(new Error("401 token=secret"))
			.mockRejectedValueOnce(new Error("still unavailable"))
			.mockResolvedValueOnce(handle("search"))
		const lease = await acquireMcpPool([{ name: "search", command: "server" }])

		expect(lease.states()).toEqual([
			expect.objectContaining({ name: "search", status: "unavailable", reason: "authentication_failed" }),
		])
		await expect(lease.ensureConnected("search")).resolves.toBeNull()
		await expect(lease.ensureConnected("search")).resolves.toMatchObject({ name: "search" })
		expect(connectMock).toHaveBeenCalledTimes(3)
		expect(lease.states()[0]).toMatchObject({ name: "search", status: "available" })

		await lease.release()
	})

	it("coalesces simultaneous attempts for the same server", async () => {
		connectMock.mockRejectedValueOnce(new Error("offline"))
		const lease = await acquireMcpPool([{ name: "search", command: "server" }])
		let resolveConnection: ((value: MCPClientHandle) => void) | undefined
		connectMock.mockImplementation(() => new Promise<MCPClientHandle>((resolve) => (resolveConnection = resolve)))
		const first = lease.ensureConnected("search")
		const second = lease.ensureConnected("search")
		await vi.waitFor(() => expect(connectMock).toHaveBeenCalledTimes(2))
		resolveConnection!(handle("search"))
		expect(await first).toBe(await second)

		await lease.release()
	})

	it("can acquire immediately while initial connections continue in the background", async () => {
		let resolveConnection: ((value: MCPClientHandle) => void) | undefined
		connectMock.mockImplementation(() => new Promise<MCPClientHandle>((resolve) => (resolveConnection = resolve)))

		const lease = await acquireMcpPool([{ name: "search", command: "server" }], { waitForInitial: false })
		expect(lease.handles()).toEqual([])
		resolveConnection!(handle("search"))
		await expect(lease.ensureConnected("search", { wait: true })).resolves.toMatchObject({ name: "search" })
		await lease.release()
	})

	it("stops waiting for a shared connection when the caller is aborted", async () => {
		let resolveConnection: ((value: MCPClientHandle) => void) | undefined
		connectMock.mockImplementation(() => new Promise<MCPClientHandle>((resolve) => (resolveConnection = resolve)))
		const lease = await acquireMcpPool([{ name: "search", command: "server" }], { waitForInitial: false })
		const controller = new AbortController()
		const waiting = lease.ensureConnected("search", { wait: true, signal: controller.signal })
		controller.abort()
		await expect(waiting).resolves.toBeNull()
		resolveConnection!(handle("search"))
		await expect(lease.ensureConnected("search", { wait: true })).resolves.toMatchObject({ name: "search" })
		await lease.release()
	})

	it("reconnects a transport that becomes unhealthy without another assistant run", async () => {
		vi.useFakeTimers()
		try {
			const firstHandle = handle("search")
			const recoveredHandle = handle("search", "recovered")
			connectMock.mockResolvedValueOnce(firstHandle).mockResolvedValueOnce(recoveredHandle)
			const lease = await acquireMcpPool([{ name: "search", command: "server" }])
			await lease.release()

			firstHandle.markUnhealthy?.(new Error("transport closed"))
			await vi.advanceTimersByTimeAsync(1_000)
			expect(connectMock).toHaveBeenCalledTimes(2)
			const laterLease = await acquireMcpPool([{ name: "search", command: "server" }])
			expect(laterLease.handles()[0]).toBe(recoveredHandle)
			await laterLease.release()
		} finally {
			vi.useRealTimers()
		}
	})

	it("bounds one connection attempt without cancelling the pool's shared connection", async () => {
		vi.useFakeTimers()
		let resolveConnection: ((value: MCPClientHandle) => void) | undefined
		try {
			connectMock.mockImplementation(
				() => new Promise<MCPClientHandle>((resolve) => (resolveConnection = resolve)),
			)
			const lease = await acquireMcpPool([{ name: "search", command: "server" }], { waitForInitial: false })
			const waiting = lease.ensureConnected("search", { timeoutMs: 1_000 })
			await vi.advanceTimersByTimeAsync(1_000)
			await expect(waiting).resolves.toBeNull()
			expect(lease.states()[0].status).toBe("connecting")
			resolveConnection!(handle("search"))
			await expect(lease.ensureConnected("search")).resolves.toMatchObject({ name: "search" })
			await lease.release()
		} finally {
			resolveConnection?.(handle("search"))
			await shutdownPool()
			vi.useRealTimers()
		}
	})

	it("honours caller cancellation during a single connection attempt", async () => {
		let resolveConnection: ((value: MCPClientHandle) => void) | undefined
		connectMock.mockImplementation(() => new Promise<MCPClientHandle>((resolve) => (resolveConnection = resolve)))
		const lease = await acquireMcpPool([{ name: "search", command: "server" }], { waitForInitial: false })
		const controller = new AbortController()
		const waiting = lease.ensureConnected("search", { signal: controller.signal })
		controller.abort()
		await expect(waiting).resolves.toBeNull()
		resolveConnection!(handle("search"))
		await lease.ensureConnected("search")
		await lease.release()
	})

	it("shuts down current and retired generations", async () => {
		connectMock.mockImplementation((config: MCPServerConfig) =>
			Promise.resolve(handle(config.name, config.command)),
		)
		const first = await acquireMcpPool([{ name: "search", command: "v1" }])
		const second = await acquireMcpPool([{ name: "search", command: "v2" }])

		await shutdownPool()
		expect(disconnectMock).toHaveBeenCalledTimes(2)

		await first.release()
		await second.release()
	})
})

it("does not install process lifecycle handlers when connecting the pool", async () => {
	const before = ["SIGINT", "SIGTERM", "beforeExit"].map((event) => process.listenerCount(event))
	const lease = await acquireMcpPool([])
	expect(["SIGINT", "SIGTERM", "beforeExit"].map((event) => process.listenerCount(event))).toEqual(before)
	await lease.release()
})

it("reconnects when JSON process inputs change without closing an in-use connection", async () => {
	connectMock.mockImplementation((config: MCPServerConfig) => Promise.resolve(handle(config.name)))
	const first = await acquireMcpPool([{ name: "search", command: "native", env: { SEARXNG_URL: "http://one" } }])
	const previous = first.handles()[0]
	const next = await acquireMcpPool([{ name: "search", command: "native", env: { SEARXNG_URL: "http://two" } }])
	expect(connectMock).toHaveBeenCalledTimes(2)
	expect(next.handles()[0]).not.toBe(previous)
	expect(disconnectMock).not.toHaveBeenCalledWith(previous)
	await first.release()
	expect(disconnectMock).toHaveBeenCalledWith(previous)
	await next.release()
})
