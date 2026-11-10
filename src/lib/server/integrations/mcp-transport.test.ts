import { randomUUID } from "node:crypto"
import { createServer } from "node:http"
import { mkdtempSync, rmSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { afterAll, beforeAll, expect, it, vi } from "vitest"
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js"
import { fixtureServer, tools, result } from "../../../../packages/mcp-client/testdata/server.mjs"
import { callMCPToolByRawName, type MCPClientHandle } from "./mcp"
import { acquireMcpPool, shutdownPool } from "./mcp-pool"

const fixture = vi.hoisted(() => ({ url: "" }))
vi.mock("../core/settings", () => ({ loadDeviceSettings: () => ({ browserSearchBaseUrl: fixture.url }) }))
vi.mock("../chat/assets", async (original) => ({
	...(await original<typeof import("../chat/assets")>()),
	saveAssetBuffer: vi.fn(),
}))
const connections = new Map<MCPClientHandle, Awaited<ReturnType<typeof acquireMcpPool>>>()
async function connectMCPServer(config: import("$lib/types/settings").MCPServerConfig) {
	const lease = await acquireMcpPool([config])
	const handle = lease.handles()[0]
	if (!handle) {
		const state = lease.states()[0]
		await lease.release()
		throw new Error(state?.reason ?? "MCP connection unavailable")
	}
	connections.set(handle, lease)
	return handle
}
async function disconnectMCPServer(handle: MCPClientHandle) {
	await connections.get(handle)?.release()
	connections.delete(handle)
}
const calls: { transport: string; name: string; args: unknown }[] = [],
	fallbacks: unknown[] = []
const streamRequests: {
	method: string | undefined
	version: string | string[] | undefined
	session: string | string[] | undefined
}[] = []
const sessions = new Map<
	string,
	{ transport: StreamableHTTPServerTransport; server: ReturnType<typeof fixtureServer> }
>()
let directory = "",
	http: ReturnType<typeof createServer>
let loseNextResponse = false
let errorStatusWithResult = false
beforeAll(async () => {
	directory = mkdtempSync(join(tmpdir(), "mcp-predecessor-"))
	http = createServer((request, response) => {
		void (async () => {
			let text = ""
			for await (const chunk of request) text += String(chunk)
			const body = text ? (JSON.parse(text) as Record<string, unknown>) : undefined
			if (request.url === "/mcp") {
				if (body?.method === "tools/call" && errorStatusWithResult) {
					errorStatusWithResult = false
					response.statusCode = 500
					response.setHeader("content-type", "application/json")
					response.end(
						JSON.stringify({
							jsonrpc: "2.0",
							id: body.id,
							result: { content: [{ type: "text", text: "Not a successful HTTP response" }] },
						}),
					)
					return
				}
				if (body?.method === "tools/call" && loseNextResponse) {
					loseNextResponse = false
					response.write = () => {
						response.destroy()
						return false
					}
				}
				streamRequests.push({
					method: request.method,
					version: request.headers["mcp-protocol-version"],
					session: request.headers["mcp-session-id"],
				})
				const id = request.headers["mcp-session-id"]
				let selected = typeof id === "string" ? sessions.get(id) : undefined
				if (!selected) {
					const server = fixtureServer((name: string, args: unknown) =>
						calls.push({ transport: "http", name, args }),
					)
					const transport: StreamableHTTPServerTransport = new StreamableHTTPServerTransport({
						sessionIdGenerator: () => randomUUID(),
						onsessioninitialized: (id): void => {
							sessions.set(id, { transport, server })
						},
					})
					await server.connect(transport)
					selected = { transport, server }
				}
				await selected.transport.handleRequest(request, response, body)
				return
			}
			response.setHeader("content-type", "application/json")
			if (request.url === "/tools") {
				response.end(JSON.stringify({ tools }))
				return
			}
			if (request.url === "/call") {
				const name = String(body?.name),
					args = body?.arguments as Record<string, unknown>
				calls.push({ transport: "http-adapter", name, args })
				response.end(JSON.stringify(result(name, args)))
				return
			}
			if (request.url === "/search") {
				fallbacks.push(body)
				response.end("Browser search result")
				return
			}
			response.statusCode = 404
			response.end("{}")
		})().catch(() => {
			response.statusCode = 500
			response.end("Controlled fixture failure")
		})
	})
	await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", resolve))
	const address = http.address()
	if (!address || typeof address === "string") throw new Error("Fixture listener unavailable")
	fixture.url = `http://127.0.0.1:${address.port}`
})
afterAll(async () => {
	await shutdownPool()
	await Promise.all(
		[...sessions.values()].map(async ({ server, transport }) => {
			await transport.close()
			await server.close()
		}),
	)
	http.closeAllConnections()
	await new Promise<void>((resolve) => http.close(() => resolve()))
	rmSync(directory, { recursive: true, force: true })
})

it("keeps the SDK standalone SSE listener and negotiated protocol headers", async () => {
	await shutdownPool()
	const start = streamRequests.length
	const handle = await connectMCPServer({
		name: "sse-listener",
		transport: "http",
		url: fixture.url + "/mcp",
		headers: { "X-Fixture": "configured" },
	})
	expect(handle.transport).toBe("http")
	const session = [...sessions.keys()].at(-1)
	expect(session).toMatch(/^[0-9a-f-]{36}$/)
	await vi.waitFor(() =>
		expect(streamRequests.slice(start)).toContainEqual({
			method: "GET",
			version: "2025-11-25",
			session,
		}),
	)
	await expect(callMCPToolByRawName(handle, "echo", { limit: 2 })).resolves.toBe('{"limit":2}')
	await disconnectMCPServer(handle)
})

it("reports a lost Streamable HTTP reply without replaying the accepted call", async () => {
	await shutdownPool()
	const handle = await connectMCPServer({ name: "lost-http", transport: "http", url: fixture.url + "/mcp" })
	const before = calls.length
	loseNextResponse = true
	await expect(callMCPToolByRawName(handle, "echo", { limit: 3 })).rejects.toMatchObject({ outcomeUnknown: true })
	expect(calls.slice(before).filter((call) => call.name === "echo")).toHaveLength(1)
	const lease = connections.get(handle)!
	expect(await lease.ensureConnected("lost-http", { wait: true, timeoutMs: 3000 })).toBeTruthy()
	expect(calls.slice(before).filter((call) => call.name === "echo")).toHaveLength(1)
	await disconnectMCPServer(handle)
})

it("distinguishes a received protocol error from a lost reply", async () => {
	await shutdownPool()
	const handle = await connectMCPServer({ name: "rpc-error", transport: "http", url: fixture.url + "/mcp" })
	await expect(callMCPToolByRawName(handle, "echo", { protocolError: true })).rejects.toThrow(
		"Controlled protocol error",
	)
	await disconnectMCPServer(handle)
})

it("does not turn an HTTP failure into success because its body resembles a result", async () => {
	await shutdownPool()
	const handle = await connectMCPServer({ name: "http-failure", transport: "http", url: fixture.url + "/mcp" })
	errorStatusWithResult = true
	await expect(callMCPToolByRawName(handle, "echo", {})).rejects.toMatchObject({ outcomeUnknown: true })
	await disconnectMCPServer(handle)
})
