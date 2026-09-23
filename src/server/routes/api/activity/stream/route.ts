import type { RequestEvent } from "$lib/server/http-kit"
import { boundedQueryInteger } from "$lib/server/http"
import {
	activityVisibleToUser,
	encodeActivitySse,
	recentActivity,
	subscribeActivity,
} from "$lib/server/observability/activity"
import { currentUserId } from "$lib/server/core/users"

const HEARTBEAT_MS = 15000

export function GET({ request, url }: RequestEvent): Response {
	const userId = currentUserId()
	const encoder = new TextEncoder()
	const since = boundedQueryInteger(
		url.searchParams.get("since") ?? request.headers.get("last-event-id"),
		"since",
		0,
		0,
		Number.MAX_SAFE_INTEGER,
	)

	let unsubscribe: (() => void) | null = null
	let heartbeat: ReturnType<typeof setInterval> | null = null

	const stream = new ReadableStream({
		start(controller) {
			let closed = false
			const write = (line: string) => {
				if (closed) return
				try {
					controller.enqueue(encoder.encode(line))
				} catch {
					closed = true
					if (unsubscribe) unsubscribe()
					if (heartbeat) clearInterval(heartbeat)
				}
			}

			write(`: connected ${Date.now()}\n\n`)
			for (const event of recentActivity(since)) {
				if (activityVisibleToUser(event, userId)) write(encodeActivitySse(event))
			}
			unsubscribe = subscribeActivity((event) => {
				if (activityVisibleToUser(event, userId)) write(encodeActivitySse(event))
			})
			heartbeat = setInterval(() => write(`: heartbeat ${Date.now()}\n\n`), HEARTBEAT_MS)
		},
		cancel() {
			if (unsubscribe) unsubscribe()
			if (heartbeat) clearInterval(heartbeat)
		},
	})

	return new Response(stream, {
		headers: {
			"Content-Type": "text/event-stream",
			"Cache-Control": "no-cache",
			"X-Accel-Buffering": "no",
		},
	})
}
