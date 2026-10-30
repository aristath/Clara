import { createServer } from "node:http"
import { once } from "node:events"
import { describe, expect, it, vi } from "vitest"
import { Agent } from "undici"
import { createLLMClient } from "./llm"

vi.mock("undici", async () => {
	const actual = await vi.importActual<typeof import("undici")>("undici")
	return {
		...actual,
		Agent: vi.fn(function (options: import("undici").Agent.Options) {
			return new actual.Agent(options)
		}),
	}
})

describe("LLM streaming transport", () => {
	it("carries scheduling priority in headers without changing model input, including a background override", async () => {
		const received: { priority: string | string[] | undefined; body: unknown }[] = []
		const server = createServer((request, response) => {
			let body = ""
			request.on("data", (chunk: Buffer) => {
				body += chunk.toString()
			})
			request.on("end", () => {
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
		}
		try {
			await client.chat.completions.create(body)
			await client.chat.completions.create(body, { headers: { "x-inference-priority": "background" } })
			expect(received.map((request) => request.priority)).toEqual(["interactive", "background"])
			expect(received.map((request) => request.body)).toEqual([body, body])
		} finally {
			server.closeAllConnections()
			server.close()
		}
	})
	it("uses thirty-minute idle limits and streams a response delayed after headers", async () => {
		expect(Agent).toHaveBeenCalledWith({ bodyTimeout: 1_800_000, headersTimeout: 1_800_000 })
		const server = createServer((_request, response) => {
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
		const dispatcher = (client.fetchOptions as { dispatcher: Agent }).dispatcher
		const dispatch = vi.spyOn(dispatcher, "dispatch")
		try {
			expect(client.timeout).toBe(1_800_000)
			const stream = await client.chat.completions.create({ model: "test", messages: [], stream: true })
			let content = ""
			for await (const chunk of stream) content += chunk.choices[0]?.delta.content ?? ""
			expect(content).toBe("ready")
			expect(dispatch).toHaveBeenCalledOnce()
			const abort = new AbortController()
			const cancellable = await client.chat.completions.create(
				{ model: "test", messages: [], stream: true },
				{ signal: abort.signal },
			)
			const next = cancellable[Symbol.asyncIterator]().next()
			abort.abort()
			// The SDK ends an explicitly cancelled stream without throwing.
			await expect(next).resolves.toMatchObject({ done: true })
		} finally {
			server.closeAllConnections()
			server.close()
			await dispatcher.close()
		}
	})
})
