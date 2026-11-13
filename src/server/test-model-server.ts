import { testTokenCount } from "./test-tokenizer"
import { createServer, type ServerResponse } from "node:http"

export interface TestModelInput {
	messages: { role: string; name?: string; content: unknown }[]
	max_tokens?: number
}

/** Controlled local metadata and inference; the application owns execution. */
export async function startTestModelServer(
	complete?: (input: TestModelInput, response: ServerResponse) => Promise<void>,
) {
	const server = createServer((request, response) => {
		void (async () => {
			if (request.url === "/api/token-count") {
				let body = ""
				for await (const chunk of request) body += String(chunk)
				response.setHeader("Content-Type", "application/json")
				response.end(JSON.stringify(await testTokenCount(JSON.parse(body), 262144)))
				return
			}
			if (request.url === "/v1/models" || request.url === "/api/models" || request.url === "/api/aliases") {
				response.setHeader("Content-Type", "application/json")
				response.end(
					JSON.stringify(
						request.url === "/v1/models"
							? { data: [{ id: "e2e-model", context_window: 262144 }] }
							: request.url === "/api/models"
								? [{ id: "e2e-model", context: 262144 }]
								: [],
					),
				)
				return
			}
			if (complete && request.url === "/v1/chat/completions") {
				let body = ""
				for await (const chunk of request) body += String(chunk)
				const input = JSON.parse(body) as TestModelInput
				response.setHeader("Content-Type", "text/event-stream")
				response.flushHeaders()
				if (input.max_tokens === 32) {
					response.end(
						`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "Fixture conversation" } }] })}\n\ndata: [DONE]\n\n`,
					)
					return
				}
				await complete(input, response)
				return
			}
			response
				.writeHead(404, { "Content-Type": "application/json" })
				.end(JSON.stringify({ error: "Unknown fixture endpoint" }))
		})().catch((error: unknown) => response.destroy(error instanceof Error ? error : undefined))
	})
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
	const port = (server.address() as { port: number }).port
	const baseUrl = `http://127.0.0.1:${port}/v1`
	return {
		baseUrl,
		async close(this: void) {
			server.closeAllConnections()
			await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())))
		},
	}
}
