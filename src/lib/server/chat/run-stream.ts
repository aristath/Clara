import { encodeChatStreamEvent, formatToolCallTrace, formatToolResultTrace, type ChatStreamEvent } from "@clara/shared"
import { subscribeChatRun, type ChatRun } from "./run-state"

const COMPACT_SENTINEL = "\n__COMPACT__:"
const ERROR_SENTINEL = "\n__ERROR__:"
const CONTEXT_USAGE_SENTINEL = "\n__CONTEXT__:"

/** HTTP edge adapter; plaintext remains available for existing API consumers. */
export function streamChatRun(run: ChatRun, structured = false, afterEventIndex = -1): Response {
	const encoder = new TextEncoder()
	let unsubscribe: (() => void) | undefined
	let closed = false
	const stream = new ReadableStream({
		start(controller) {
			unsubscribe = subscribeChatRun(
				run,
				(event, eventIndex) => {
					if (closed) return
					if (!event) {
						closed = true
						controller.close()
						return
					}
					const payload = structured
						? encodeChatStreamEvent(event, eventIndex)
						: encodeLegacyChatStreamEvent(event)
					if (!payload) return
					controller.enqueue(encoder.encode(payload))
				},
				afterEventIndex,
			)
		},
		cancel() {
			closed = true
			unsubscribe?.()
		},
	})

	return new Response(stream, {
		headers: {
			"Content-Type": structured ? "application/x-ndjson; charset=utf-8" : "text/plain; charset=utf-8",
			"Cache-Control": "no-cache",
			"X-Accel-Buffering": "no",
			"X-Chat-Run-Id": run.id,
			"X-Assistant-Message-Id": String(run.assistantMessageId),
			"X-Chat-Original-Assistant-Message-Id": String(run.rootAssistantMessageId),
		},
	})
}

function encodeLegacyChatStreamEvent(event: ChatStreamEvent): string | null {
	if (event.type === "text") return event.text
	if (event.type === "tool_call") return formatToolCallTrace(event.name, event.args)
	if (event.type === "tool_result") return formatToolResultTrace(event.name, event.result)
	if (event.type === "context") {
		return `${CONTEXT_USAGE_SENTINEL}${Buffer.from(JSON.stringify(event.usage)).toString("base64")}\n`
	}
	// Server-owned compaction must be invisible to stale legacy clients. Older
	// clients treat the compact sentinel as an instruction to overwrite Core's
	// transcript after the stream ends, which can erase a post-compaction reply.
	if (event.type === "compaction_committed" || event.type === "context_snapshot_committed") return null
	if (event.type === "compact") return `${COMPACT_SENTINEL}${event.payload}`
	if (event.type === "error") return `${ERROR_SENTINEL}${event.error}`
	// Steer events have no legacy representation; stale clients simply don't see them.
	return null
}
