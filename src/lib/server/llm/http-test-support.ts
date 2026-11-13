import { testTokenCount } from "../../../server/test-tokenizer"
import { createServer } from "node:http"
import { once } from "node:events"
import { afterEach, afterAll } from "vitest"
import type OpenAI from "openai"

const testServers: ReturnType<typeof createServer>[] = []
const fileServers: ReturnType<typeof createServer>[] = []
async function close(servers: ReturnType<typeof createServer>[]) {
	for (const server of servers.splice(0)) {
		server.closeAllConnections()
		await new Promise<void>((resolve) => server.close(() => resolve()))
	}
}
afterEach(() => close(testServers))
afterAll(() => close(fileServers))

/** Real HTTP lets consumer fixtures exercise the native request boundary. */
export async function modelTestEndpoint(
	fetch: typeof globalThis.fetch,
	scope: "test" | "file" = "test",
	models?: { id: string; context: number }[],
): Promise<string> {
	const server = createServer((incoming, outgoing) => {
		void (async () => {
			const abort = new AbortController()
			outgoing.on("close", () => abort.abort())
			let body = ""
			for await (const part of incoming) body += part
			if (incoming.url === "/api/token-count") {
				outgoing.writeHead(200, { "Content-Type": "application/json" })
				const input = JSON.parse(body) as { model?: string }
				outgoing.end(
					JSON.stringify(
						await testTokenCount(input, models?.find((model) => model.id === input.model)?.context),
					),
				)
				return
			}
			try {
				const response = await fetch(`http://fixture${incoming.url}`, {
					method: incoming.method,
					headers: incoming.headers as Record<string, string>,
					...(body ? { body } : {}),
					signal: abort.signal,
				})
				outgoing.writeHead(response.status, Object.fromEntries(response.headers))
				outgoing.flushHeaders()
				if (response.body)
					for await (const chunk of response.body) {
						if (!outgoing.write(chunk)) await once(outgoing, "drain", { signal: abort.signal })
					}
				outgoing.end()
			} catch (error) {
				if (!abort.signal.aborted) outgoing.destroy(error instanceof Error ? error : undefined)
			}
		})().catch((error) => outgoing.destroy(error instanceof Error ? error : undefined))
	})
	const servers = scope === "test" ? testServers : fileServers
	servers.push(server)
	server.listen(0, "127.0.0.1")
	await once(server, "listening")
	return `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`
}

type Provider = (
	request: OpenAI.Chat.ChatCompletionCreateParamsStreaming,
	options: { signal: AbortSignal; headers: Record<string, string> },
) => unknown
export async function modelTestClient(
	create: Provider,
	scope: "test" | "file" = "test",
	models?: { id: string; context: number }[],
) {
	const baseURL = await modelTestEndpoint(
		async (url, init) => {
			if (models && typeof url === "string") {
				if (url.endsWith("/api/models")) return Response.json(models)
				if (url.endsWith("/api/aliases")) return Response.json([])
			}
			// Metadata and tokenizer requests must never reach the completion fixture.
			if (typeof url === "string" && !new URL(url).pathname.endsWith("/chat/completions"))
				return Response.json({ error: "Fixture model endpoint unavailable" }, { status: 404 })
			if (!init?.body) return Response.json({ error: "Fixture model metadata unavailable" }, { status: 404 })
			const request = JSON.parse(init?.body as string) as OpenAI.Chat.ChatCompletionCreateParamsStreaming
			try {
				const reply = await create(request, {
					signal: init.signal!,
					headers: Object.fromEntries(new Headers(init?.headers)),
				})
				if (!request.stream) return Response.json(reply)
				const iterator = (reply as AsyncIterable<unknown>)[Symbol.asyncIterator]()
				return new Response(
					new ReadableStream({
						async pull(controller) {
							try {
								const next = await iterator.next()
								if (next.done) {
									controller.enqueue(new TextEncoder().encode("data: [DONE]\n\n"))
									controller.close()
								} else
									controller.enqueue(
										new TextEncoder().encode(`data: ${JSON.stringify(next.value)}\n\n`),
									)
							} catch (error) {
								controller.enqueue(
									new TextEncoder().encode(
										`data: ${JSON.stringify({ error: { message: error instanceof Error ? error.message : String(error) } })}\n\n`,
									),
								)
								controller.close()
							}
						},
						async cancel() {
							await iterator.return?.()
						},
					}),
					{ headers: { "content-type": "text/event-stream" } },
				)
			} catch (error) {
				const failure = error as { message?: string; status?: number; headers?: HeadersInit }
				return Response.json(
					{ error: { message: failure.message ?? String(error) } },
					{ status: failure.status ?? 500, headers: failure.headers },
				)
			}
		},
		scope,
		models,
	)
	return { baseURL, apiKey: "test", priority: "normal" as const }
}
