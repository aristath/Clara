import {
	encodeChatStreamEvent,
	CHAT_STREAM_HEARTBEAT_MS,
	CHAT_STREAM_END_LINE,
	CHAT_STREAM_LIVENESS_HEADER,
} from "@clara/shared"
import { subscribeChatRun, type ChatRun } from "./run-state"

/** Stream canonical chat events with liveness and completion markers. */
export function streamChatRun(run: ChatRun, afterEventIndex = -1): Response {
	const encoder = new TextEncoder()
	let unsubscribe: (() => void) | undefined
	let closed = false
	let heartbeat: ReturnType<typeof setInterval> | undefined
	const stream = new ReadableStream({
		start(controller) {
			controller.enqueue(encoder.encode("\n"))
			unsubscribe = subscribeChatRun(
				run,
				(event, eventIndex) => {
					if (closed) return
					if (!event) {
						closed = true
						clearInterval(heartbeat)
						controller.enqueue(encoder.encode(`${CHAT_STREAM_END_LINE}\n`))
						controller.close()
						return
					}
					const payload = encodeChatStreamEvent(event, eventIndex)
					if (!payload) return
					controller.enqueue(encoder.encode(payload))
				},
				afterEventIndex,
			)
			if (!closed) {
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
			[CHAT_STREAM_LIVENESS_HEADER]: "1",
			"Content-Type": "application/x-ndjson; charset=utf-8",
			"Cache-Control": "no-cache",
			"X-Accel-Buffering": "no",
			"X-Chat-Run-Id": run.id,
			"X-Assistant-Message-Id": String(run.assistantMessageId),
			"X-Chat-Original-Assistant-Message-Id": String(run.rootAssistantMessageId),
		},
	})
}
