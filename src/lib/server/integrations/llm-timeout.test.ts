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
