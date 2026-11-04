import { expect, it, vi } from "vitest"
import { execFileSync } from "node:child_process"
import { resolve } from "node:path"
import { createLLMClient, streamChatCompletion } from "../integrations/llm"
import { modelTestEndpoint } from "./http-test-support"
import { streamLoopProtectedChatCompletion } from "./loop-protected-chat"

it("does not replay an uncertain model invocation after its actual process dies", async () => {
	let cancelled = false
	const provider = vi.fn<typeof fetch>((_url, init) =>
		Promise.resolve(
			new Response(
				new ReadableStream({
					start(controller) {
						controller.enqueue(
							new TextEncoder().encode('data: {"choices":[{"delta":{"content":"first"}}]}\n\n'),
						)
						init?.signal?.addEventListener(
							"abort",
							() => {
								cancelled = true
								controller.close()
							},
							{ once: true },
						)
					},
				}),
				{ headers: { "content-type": "text/event-stream" } },
			),
		),
	)
	const connection = createLLMClient(await modelTestEndpoint(provider), "test")
	const stream = streamChatCompletion(connection, { model: "fixture", messages: [], stream: true })
	expect(await stream.next()).toMatchObject({ done: false, value: { choices: [{ delta: { content: "first" } }] } })
	const children = execFileSync(
		"pgrep",
		["-P", String(process.pid), "-f", resolve(".bin/llm-response") + " --request"],
		{ encoding: "utf8" },
	)
		.trim()
		.split("\n")
	expect(children).toHaveLength(1)
	process.kill(Number(children[0]), "SIGKILL")
	await expect(stream.next()).rejects.toThrow("disconnected")
	await vi.waitFor(() => expect(cancelled).toBe(true))
	expect(provider).toHaveBeenCalledOnce()
})

it("cancels inference when an incremental consumer stops reading", async () => {
	let cancelled = false
	const provider = vi.fn<typeof fetch>((_url, init) =>
		Promise.resolve(
			new Response(
				new ReadableStream({
					start(controller) {
						controller.enqueue(
							new TextEncoder().encode('data: {"choices":[{"delta":{"content":"first"}}]}\n\n'),
						)
						init?.signal?.addEventListener(
							"abort",
							() => {
								cancelled = true
								controller.close()
							},
							{ once: true },
						)
					},
				}),
			),
		),
	)
	const stream = streamChatCompletion(createLLMClient(await modelTestEndpoint(provider)), {
		model: "fixture",
		messages: [],
		stream: true,
	})
	await stream.next()
	await stream.return()
	await vi.waitFor(() => expect(cancelled).toBe(true))
	expect(provider).toHaveBeenCalledOnce()
})

it("acknowledges application request changes before native submission", async () => {
	const provider = vi
		.fn<typeof fetch>()
		.mockResolvedValue(
			new Response('data: {"choices":[{"delta":{"content":"done"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n'),
		)
	const onRequest = vi.fn((request: { max_tokens?: number | null }) => {
		request.max_tokens = 19
	})
	for await (const _chunk of streamLoopProtectedChatCompletion(
		createLLMClient(await modelTestEndpoint(provider)),
		{ model: "fixture", messages: [], stream: true },
		{ onRequest },
	))
		void _chunk
	expect(onRequest).toHaveBeenCalledOnce()
	expect(JSON.parse(provider.mock.calls[0][1]!.body as string)).toMatchObject({ max_tokens: 19 })
})

it("closes a newly spawned request if its input cannot be serialized", async () => {
	const messages: unknown[] = []
	messages.push(messages)
	const request = streamChatCompletion(createLLMClient("http://unused.invalid/v1"), {
		model: "fixture",
		messages: messages as never,
		stream: true,
	})
	await expect(request.next()).rejects.toThrow("circular")
	const children = execFileSync("ps", ["--ppid", String(process.pid), "-o", "args="], { encoding: "utf8" })
	expect(children).not.toContain(resolve(".bin/llm-response") + " --request")
})
