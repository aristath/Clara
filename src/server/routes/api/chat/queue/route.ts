import { getChatRunAsync } from "$lib/server/chat/run-state"
import { error, json, type RequestEvent } from "$lib/server/http-kit"
import { readJsonBody } from "$lib/server/http"
import { chatSessionIsLocked, getChatSession } from "$lib/server/chat/sessions"
import {
	QueueConflictError,
	getChatQueueState,
	queueChatMessage,
	retryQueuedChatMessage,
	startChatMessageQueue,
} from "$lib/server/chat/message-queue"
import { displayText, normalizeContent } from "$lib/types/chat"

export async function GET({ url, request }: RequestEvent) {
	const sessionId = url.searchParams.get("sessionId") ?? ""
	if (!getChatSession(sessionId)) error(404, "Session not found")
	if (chatSessionIsLocked(sessionId)) error(423, "Session is locked")
	return json(getChatQueueState(sessionId, await getChatRunAsync(null, sessionId, request.signal)))
}

export async function POST({ request }: RequestEvent) {
	const raw = await readJsonBody(request)
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) error(400, "Request body must be an object")
	const body = raw as {
		requestId?: unknown
		sessionId?: unknown
		content?: unknown
		temperature?: unknown
		agentId?: unknown
		skillId?: unknown
		retryId?: unknown
	}
	if (body.sessionId != null && (typeof body.sessionId !== "string" || !getChatSession(body.sessionId)))
		error(404, "Session not found")
	if (body.retryId !== undefined) {
		if (typeof body.sessionId !== "string") error(400, "sessionId is required for retry")
		if (!Number.isSafeInteger(body.retryId) || !retryQueuedChatMessage(body.retryId as number, body.sessionId))
			error(404, "Failed queued message not found")
		startChatMessageQueue()
		return json({ ok: true }, { status: 202 })
	}
	if (typeof body.requestId !== "string" || !/^[a-zA-Z0-9_-]{1,120}$/.test(body.requestId))
		error(400, "requestId is required")
	const content = normalizeContent(body.content)
	if (
		!displayText(content).trim() &&
		!content.parts.some((part) => part.type === "image" || part.type === "external_context")
	)
		error(400, "content must not be empty")
	if (
		body.temperature !== undefined &&
		(typeof body.temperature !== "number" ||
			!Number.isFinite(body.temperature) ||
			body.temperature < 0 ||
			body.temperature > 2)
	)
		error(400, "temperature must be between 0 and 2")
	for (const field of ["agentId", "skillId"] as const)
		if (
			body[field] !== undefined &&
			body[field] !== null &&
			(typeof body[field] !== "string" || body[field].length > 200)
		)
			error(400, `${field} must be a string`)
	let message
	try {
		message = queueChatMessage({
			requestId: body.requestId,
			sessionId: body.sessionId,
			content,
			temperature: body.temperature,
			agentId: body.agentId as string | null | undefined,
			skillId: body.skillId as string | undefined,
		})
	} catch (err) {
		if (err instanceof QueueConflictError) error(409, err.message)
		throw err
	}
	startChatMessageQueue()
	return json({ message }, { status: 202 })
}
