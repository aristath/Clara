import { Readable } from "node:stream"
import { openDomainStream } from "../core/domain-stream.ts"
import type { ChatRun } from "./run-state.ts"

/** Forward the native producer; observer disconnect never cancels execution. */
export async function streamChatRun(run: ChatRun, afterEventIndex = -1): Promise<Response> {
	const incoming = await openDomainStream("/_clara/live/run", {
		user: run.userId,
		id: run.id,
		events: "1",
		afterEventIndex: String(afterEventIndex),
	})
	const headers = new Headers()
	for (const [key, value] of Object.entries(incoming.headers)) if (typeof value === "string") headers.set(key, value)
	return new Response(Readable.toWeb(incoming) as ReadableStream<Uint8Array>, { headers })
}
