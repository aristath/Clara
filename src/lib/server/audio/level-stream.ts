interface Level {
	peak: number
	available: boolean
}
type Subscribe = (userId: string, listener: (level: Level) => void, onClose: () => void) => () => void

export function audioLevelStream(request: Request, userId: string, subscribe: Subscribe): Response {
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
			unsubscribe = subscribe(
				userId,
				(level) => {
					if (!closed) controller.enqueue(encoder.encode(`data: ${JSON.stringify(level)}\n\n`))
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
