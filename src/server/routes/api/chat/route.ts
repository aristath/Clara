import { error, type RequestEvent } from "$lib/server/http-kit"
import {
	abortChatRun,
	cleanupRecentChatRuns,
	createEphemeralChatRun,
	createPersistentChatRun,
	executeChatRun,
	getChatRun,
	hasRunningChatRun,
	streamChatRun,
	type ChatRequestBody,
} from "$lib/server/chat/runner"
import { STRUCTURED_CHAT_STREAM_HEADER, STRUCTURED_CHAT_STREAM_VALUE } from "$lib/chat-stream"
import { readJsonBody } from "$lib/server/http"
import { getChatSession } from "$lib/server/chat/sessions"

export async function GET({ request, url }: RequestEvent) {
	cleanupRecentChatRuns()
	const run = getChatRun(url.searchParams.get("runId"), url.searchParams.get("sessionId"))
	if (!run) return new Response(null, { status: 204 })
	return streamChatRun(run, wantsStructuredChatStream(request))
}

export async function DELETE({ url }: RequestEvent) {
	const run = getChatRun(url.searchParams.get("runId"), url.searchParams.get("sessionId"))
	if (!run || !abortChatRun(run)) return new Response(null, { status: 404 })
	return new Response(null, { status: 204 })
}

export async function POST({ request }: RequestEvent) {
	cleanupRecentChatRuns()
	const structured = wantsStructuredChatStream(request)
	const body = await readJsonBody(request) as ChatRequestBody
	const { messages, sessionId } = body
	if (!Array.isArray(messages)) error(400, "messages must be an array")

	if (!sessionId) {
		const run = createEphemeralChatRun()
		void executeChatRun(run, body)
		return streamChatRun(run, structured)
	}

	if (!getChatSession(sessionId)) error(404, "Session not found")
	if (hasRunningChatRun(sessionId)) error(409, "Chat run already in progress")

	const run = createPersistentChatRun(sessionId)
	void executeChatRun(run, body)
	return streamChatRun(run, structured)
}

function wantsStructuredChatStream(request: Request): boolean {
	return request.headers.get(STRUCTURED_CHAT_STREAM_HEADER) === STRUCTURED_CHAT_STREAM_VALUE
}
