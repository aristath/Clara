import {
	encodeChatStreamEvent,
	formatToolCallTrace,
	formatToolResultTrace,
	CHAT_STREAM_HEARTBEAT_MS,
	CHAT_STREAM_END_LINE,
	CHAT_STREAM_LIVENESS_HEADER,
	type ChatStreamEvent,
} from "@clara/shared"
import { subscribeChatRun, type ChatRun } from "./run-state"

const ERROR_SENTINEL = "\n__ERROR__:"
const CONTEXT_USAGE_SENTINEL = "\n__CONTEXT__:"

/** HTTP edge adapter; plaintext remains available for existing API consumers. */
export function streamChatRun(run: ChatRun, structured = false, afterEventIndex = -1): Response {
	const encoder = new TextEncoder()
	let unsubscribe: (() => void) | undefined
	let closed = false
	let heartbeat: ReturnType<typeof setInterval> | undefined
	const stream = new ReadableStream({
		start(controller) {
			if (structured) controller.enqueue(encoder.encode("\n"))
			unsubscribe = subscribeChatRun(
				run,
				(event, eventIndex) => {
					if (closed) return
					if (!event) {
						closed = true
						clearInterval(heartbeat)
						if (structured) controller.enqueue(encoder.encode(`${CHAT_STREAM_END_LINE}\n`))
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
			if (structured && !closed) {
				heartbeat = setInterval(() => controller.enqueue(encoder.encode("\n")), CHAT_STREAM_HEARTBEAT_MS)
				heartbeat.unref()
			}
		},
		cancel() {
			closed = true
			clearInterval(heartbeat)
			unsubscribe?.()
		},
	})

	return new Response(stream, {
		headers: {
			...(structured ? { [CHAT_STREAM_LIVENESS_HEADER]: "1" } : {}),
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
	if (event.type === "error") return `${ERROR_SENTINEL}${event.error}`
	// Steer events have no legacy representation; stale clients simply don't see them.
	return null
}
