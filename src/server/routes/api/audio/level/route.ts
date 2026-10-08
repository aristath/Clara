import type { RequestEvent } from "$lib/server/http-kit"
import { currentUserId } from "$lib/server/core/users"
import { subscribePlaybackMeter } from "$lib/server/integrations/playback-meter"

export function GET({ request }: RequestEvent): Response {
	const userId = currentUserId()
	const encoder = new TextEncoder()
	let unsubscribe: (() => void) | undefined
	let closed = false
	let close: () => void
	const stream = new ReadableStream<Uint8Array>({
		start(controller) {
			close = () => {
				if (closed) return
				closed = true
				unsubscribe?.()
				request.signal.removeEventListener("abort", close)
				controller.close()
			}
			unsubscribe = subscribePlaybackMeter(
				userId,
				(level) => {
					if (closed) return
					controller.enqueue(encoder.encode(`data: ${JSON.stringify(level)}\n\n`))
				},
				close,
			)
			request.signal.addEventListener("abort", close, { once: true })
			if (request.signal.aborted) close()
		},
		cancel() {
			closed = true
			unsubscribe?.()
			request.signal.removeEventListener("abort", close)
		},
	})
	return new Response(stream, {
		headers: {
			"Content-Type": "text/event-stream",
			"Cache-Control": "no-cache, no-transform",
			"X-Accel-Buffering": "no",
		},
	})
}
