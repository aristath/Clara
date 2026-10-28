import { createServer } from "node:http"

/** Local model endpoints for chat fixtures; keep the real recall and storage paths. */
export async function startTestEmbeddings() {
	const server = createServer((request, response) => {
		response.setHeader("Content-Type", "application/json")
		if (request.url === "/v1/models") {
			response.end(JSON.stringify({ data: [{ id: "e2e-model", context_window: 262144 }] }))
			return
		}
		if (request.method !== "POST" || request.url !== "/v1/embeddings") {
			response.writeHead(404).end(JSON.stringify({ error: "Unknown fixture endpoint" }))
			return
		}
		let body = ""
		request.on("data", (part: Buffer) => {
			body += part.toString()
		})
		request.on("end", () => {
			const { input } = JSON.parse(body) as { input: string | string[] }
			const texts = Array.isArray(input) ? input : [input]
			response.end(JSON.stringify({ data: texts.map((_, index) => ({ index, embedding: [1, 0, 0] })) }))
		})
	})
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
	const port = (server.address() as { port: number }).port
	const baseUrl = `http://127.0.0.1:${port}/v1`
	return {
		baseUrl,
		memoryStore: { embeddingBaseUrl: baseUrl, embeddingModel: "fixture", embeddingDims: 3 },
		async close() {
			server.closeAllConnections()
			await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())))
		},
	}
}
