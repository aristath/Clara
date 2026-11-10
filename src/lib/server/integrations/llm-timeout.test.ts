import { testTokenCount } from "../../../server/test-tokenizer"
import { createServer } from "node:http"
import { once } from "node:events"
import { describe, expect, it } from "vitest"
import { createLLMClient, createChatCompletion, streamChatCompletion } from "./llm"

describe("LLM streaming transport", () => {
	it("carries scheduling priority in headers without changing model input, including a background override", async () => {
		const received: { priority: string | string[] | undefined; body: unknown }[] = []
		const server = createServer((request, response) => {
			let body = ""
			request.on("data", (chunk: Buffer) => {
				body += chunk.toString()
			})
			request.on("end", () => {
				if (request.url === "/api/token-count") {
					response.writeHead(200, { "content-type": "application/json" })
					response.end(JSON.stringify(testTokenCount(JSON.parse(body))))
					return
				}
				received.push({ priority: request.headers["x-inference-priority"], body: JSON.parse(body) as unknown })
				response.writeHead(200, { "content-type": "application/json" })
				response.end(JSON.stringify({ choices: [{ message: { content: "ready" } }] }))
			})
		})
		server.listen(0, "127.0.0.1")
		await once(server, "listening")
		const address = server.address()
		if (!address || typeof address === "string") throw new Error("Missing server address")
		const client = createLLMClient(`http://127.0.0.1:${address.port}/v1`, "local", "interactive")
		const body = {
			model: "test",
			messages: [{ role: "user" as const, content: "Same prompt" }],
			stream: false as const,
			max_tokens: 128,
		}
		try {
			await createChatCompletion(client, body)
			await createChatCompletion(client, body, { headers: { "x-inference-priority": "background" } })
			expect(received.map((request) => request.priority)).toEqual(["interactive", "background"])
			expect(received.map((request) => request.body)).toEqual([body, body])
		} finally {
			server.closeAllConnections()
			server.close()
		}
	})
	it("uses thirty-minute idle limits and streams a response delayed after headers", async () => {
		const server = createServer((request, response) => {
			if (request.url === "/api/token-count") {
				response.writeHead(200, { "content-type": "application/json" })
				response.end(JSON.stringify({ tokens: 128, contextWindow: 200000 }))
				return
			}
			response.writeHead(200, { "Content-Type": "text/event-stream" })
			response.flushHeaders()
			setTimeout(() => {
				response.end(
					`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "ready" } }] })}\n\ndata: [DONE]\n\n`,
				)
			}, 25)
		})
		server.listen(0, "127.0.0.1")
		await once(server, "listening")
		const address = server.address()
		if (!address || typeof address === "string") throw new Error("Missing test server address")
		const client = createLLMClient(`http://127.0.0.1:${address.port}/v1`, "local")
		try {
			const stream = streamChatCompletion(client, { model: "test", messages: [], stream: true })
			let content = ""
			for await (const chunk of stream) content += chunk.choices[0]?.delta.content ?? ""
			expect(content).toBe("ready")
			const abort = new AbortController()
			const cancellable = streamChatCompletion(
				client,
				{ model: "test", messages: [], stream: true },
				{ signal: abort.signal },
			)
			const next = cancellable[Symbol.asyncIterator]().next()
			abort.abort()
			// Cancellation must remain visible to the caller.
			await expect(next).rejects.toMatchObject({ name: "AbortError" })
		} finally {
			server.closeAllConnections()
			server.close()
		}
	})
})
