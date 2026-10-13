import { error, json, type RequestEvent } from "$lib/server/http-kit"
import { readJsonBody } from "$lib/server/http"
import { chatSessionIsLocked, getChatSession } from "$lib/server/chat/sessions"
import { enqueueSteer, getSteerableChatRun } from "$lib/server/chat/runner"
import { stmts } from "$lib/server/core/user-db"
import { displayText, normalizeContent, serializeContent } from "$lib/types/chat"
import { QueueConflictError, getChatQueueState, trySteerChatMessage } from "$lib/server/chat/message-queue"

interface SteerRequestBody {
	sessionId?: string
	content?: unknown
	requestId?: unknown
}

/**
 * Queue a steer message for a running chat turn. The message is persisted to the
 * session immediately (so it survives refresh and shows in history at once); the
 * execution loop delivers it at the next step boundary. Returns 404 when no run is
 * active so clients can fall back to a normal message send.
 */
export async function POST({ request }: RequestEvent) {
	const body = (await readJsonBody(request)) as SteerRequestBody
	const { sessionId, content, requestId } = body
	if (!sessionId) error(400, "sessionId is required")
	if (!getChatSession(sessionId)) error(404, "Session not found")
	if (chatSessionIsLocked(sessionId)) error(423, "Session is locked")

	// Validate content before the run check so bad input gets a stable 400 even when
	// no run happens to be active.
	const normalized = normalizeContent(content)
	const hasText = displayText(normalized).trim().length > 0
	const hasImages = normalized.parts.some((part) => part.type === "image")
	if (!hasText && !hasImages) error(400, "content must not be empty")
	if (requestId !== undefined) {
		if (typeof requestId !== "string" || !/^[a-zA-Z0-9_-]{1,120}$/.test(requestId)) error(400, "Invalid requestId")
		try {
			const messageId = trySteerChatMessage({ requestId, sessionId, content: normalized })
			if (messageId === null) error(404, "No active chat run to steer")
			return json(
				{ messageId, queued: getChatQueueState(sessionId).pendingSteerIds.includes(messageId) },
				{ status: 202 },
			)
		} catch (err) {
			if (err instanceof QueueConflictError) error(409, err.message)
			throw err
		}
	}

	const run = getSteerableChatRun(sessionId)
	if (!run) error(404, "No active chat run to steer")

	// Synchronous from here on: no await between the running-check and the enqueue,
	// so the run cannot finish in between (Node is single-threaded per tick).
	const now = Date.now()
	const inserted = stmts.insertMessage.run(sessionId, "user", serializeContent(normalized), now)
	const messageId = inserted.lastInsertRowid as number
	stmts.bumpSession.run(now, sessionId)
	enqueueSteer(run, { messageId, content: normalized })
	return json({ messageId, queued: true }, { status: 202 })
}
