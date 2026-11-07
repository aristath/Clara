import { createServer, type Server } from "node:http"
import { afterEach } from "vitest"
import { acquireMcpPool } from "./mcp-pool"
import type { MCPClientHandle } from "./mcp"
import { settleTestTools } from "../tools/native-tool-test-support"

const fixtures: { server: Server; release: () => Promise<void> }[] = []

/** A real selected connection with a controlled external result. */
export async function testMcpLease(
	handle: MCPClientHandle,
	invoke: (call: { name: string; arguments: Record<string, unknown> }) => string,
) {
	const server = createServer((request, response) => {
		void (async () => {
			response.setHeader("content-type", "application/json")
			if (request.url === "/tools") {
				response.end(JSON.stringify({ tools: handle.tools }))
				return
			}
			if (request.url !== "/call") {
				response.writeHead(404).end()
				return
			}
			try {
				let body = ""
				for await (const chunk of request) body += String(chunk)
				const text = invoke(JSON.parse(body) as Parameters<typeof invoke>[0])
				response.end(JSON.stringify({ content: [{ type: "text", text }] }))
			} catch (error) {
				response.end(
					JSON.stringify({
						isError: true,
						content: [{ type: "text", text: String((error as Error).message) }],
					}),
				)
			}
		})()
	})
	const fixture = { server, release: () => Promise.resolve() }
	fixtures.push(fixture)
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
	const address = server.address()
	if (!address || typeof address === "string") throw new Error("Missing MCP fixture address")
	const lease = await acquireMcpPool([
		{ name: handle.name, transport: "http-adapter", url: `http://127.0.0.1:${address.port}` },
	])
	fixture.release = () => lease.release()
	return lease
}

afterEach(async () => {
	try {
		await settleTestTools()
	} finally {
		for (const { server, release } of fixtures.splice(0)) {
			try {
				await release()
			} finally {
				server.closeAllConnections()
				await new Promise<void>((resolve, reject) =>
					server.close((error) => (error ? reject(error) : resolve())),
				)
			}
		}
	}
})
