import { createServer } from "node:http"

/** Local model metadata for chat fixtures. Songya recall has its own integration tests. */
export async function startTestModelServer() {
	const server = createServer((request, response) => {
		response.setHeader("Content-Type", "application/json")
		if (request.url === "/v1/models") {
			response.end(JSON.stringify({ data: [{ id: "e2e-model", context_window: 262144 }] }))
			return
		}
		response.writeHead(404).end(JSON.stringify({ error: "Unknown fixture endpoint" }))
	})
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
	const port = (server.address() as { port: number }).port
	const baseUrl = `http://127.0.0.1:${port}/v1`
	return {
		baseUrl,
		async close() {
			server.closeAllConnections()
			await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())))
		},
	}
}
