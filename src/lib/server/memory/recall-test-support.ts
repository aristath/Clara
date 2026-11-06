import type { Settings } from "$lib/types/settings"
import { chatStore } from "../chat/file-store"
import { contextOwner } from "../chat/context-owner"
import { contextFrameFixture } from "../chat/context-frame-test-support"
import { toPlanningWireMessages } from "../chat/messages"
import { contextSelectionOptions } from "../chat/rolling-context"
import type { Recollection } from "../chat/related-memories"
import { createServer } from "node:http"
import { afterEach } from "vitest"

const cleanups: (() => Promise<void>)[] = []
afterEach(async () => {
	for (const close of cleanups.splice(0)) await close()
})

/** Observe real native recall requests without contacting an installed provider. */
export async function recallProvider() {
	const queries: string[][] = []
	const state = { url: "", queries, unavailable: false, items: [] as { id: string; content: string }[] }
	const server = createServer((request, response) => {
		let raw = ""
		request.on("data", (chunk: Buffer) => {
			raw += chunk.toString()
		})
		request.on("end", () => {
			const { messages } = JSON.parse(raw) as { messages: string[] }
			queries.push(messages)
			if (state.unavailable) {
				response.writeHead(503)
				response.end(JSON.stringify({ error: "controlled outage" }))
				return
			}
			response.setHeader("content-type", "application/json")
			response.end(
				JSON.stringify({
					results: messages.map(() => ({
						mode: "semantic",
						status: "ready",
						incomplete: false,
						items: state.items,
					})),
				}),
			)
		})
	})
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
	cleanups.push(async () => {
		server.closeAllConnections()
		await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())))
	})
	state.url = `http://127.0.0.1:${(server.address() as { port: number }).port}`
	return state
}

/** Exercise selection and recall together through their production owner. */
export async function loadRecollections(
	sessionId: string,
	settings: Settings,
	files = chatStore(),
	messageIds?: ReadonlySet<number>,
	options: { signal?: AbortSignal } = {},
) {
	const messages = files
		.messages(sessionId)
		.filter((message) => !messageIds || messageIds.has(message.id))
		.flatMap((message) => toPlanningWireMessages(message, { sessionId }))
	messages.unshift({ role: "system", content: "Context" })
	const selected = await contextOwner<{ recollections: [number, Recollection[]][] }>(
		{
			op: "select-context",
			directory: files.directory,
			sessionId,
			settings,
			frame: contextFrameFixture("Context").snapshot,
			messages,
			options: contextSelectionOptions(messages, { tokenLimit: Number.MAX_SAFE_INTEGER }),
		},
		options.signal,
	)
	return new Map(selected.recollections)
}
