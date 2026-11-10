import { createServer } from "node:http"
import type { MCPClientHandle } from "$lib/server/integrations/mcp"

/** An independent local HTTP-adapter peer. Native pool selection, leases,
 * cancellation and result projection remain the production implementation. */
export async function nativeMcpPeer(
	name: string,
	tools: MCPClientHandle["tools"] | (() => Promise<MCPClientHandle["tools"]>),
	call: (name: string, args: Record<string, unknown>) => string | Promise<string>,
) {
	const calls: { name: string; args: Record<string, unknown> }[] = []
	const server = createServer((request, response) => {
		void (async () => {
			response.setHeader("content-type", "application/json")
			if (request.url === "/tools") {
				response.end(JSON.stringify({ tools: typeof tools === "function" ? await tools() : tools }))
				return
			}
			if (request.url !== "/call" || request.method !== "POST") {
				response.writeHead(404).end("{}")
				return
			}
			const chunks: Buffer[] = []
			for await (const chunk of request as AsyncIterable<Uint8Array>) chunks.push(Buffer.from(chunk))
			const { name, arguments: args } = JSON.parse(Buffer.concat(chunks).toString()) as {
				name: string
				arguments: Record<string, unknown>
			}
			calls.push({ name, args })
			const text = await call(name, args)
			response.end(JSON.stringify({ content: [{ type: "text", text }] }))
		})().catch((error) => response.writeHead(500).end(String(error)))
	})
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
	const address = server.address()
	if (!address || typeof address === "string") throw new Error("Missing controlled MCP address")
	return {
		config: { name, transport: "http-adapter" as const, url: `http://127.0.0.1:${address.port}` },
		calls,
		disconnect: () => server.closeAllConnections(),
		async close() {
			server.closeAllConnections()
			await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())))
		},
	}
}
