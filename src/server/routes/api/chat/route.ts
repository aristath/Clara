import { error, type RequestEvent } from "$lib/server/http-kit"
import {
	abortChatRun,
	cleanupRecentChatRuns,
	createEphemeralChatRun,
	executeChatRun,
	getChatRun,
	getActiveOrRecentChatRun,
	hasRunningChatRun,
	streamChatRun,
	startPersistentChatRun,
	type ChatRequestBody,
} from "$lib/server/chat/runner"
import { STRUCTURED_CHAT_STREAM_HEADER, STRUCTURED_CHAT_STREAM_VALUE } from "$lib/chat-stream"
import { readJsonBody } from "$lib/server/http"
import { chatSessionIsLocked, getChatSession } from "$lib/server/chat/sessions"

export function GET({ request, url }: RequestEvent) {
	cleanupRecentChatRuns()
	const runId = url.searchParams.get("runId")
	const sessionId = url.searchParams.get("sessionId")
	const run =
		getChatRun(runId, sessionId) ??
		(!runId && sessionId && url.searchParams.get("includeRecent") === "1"
			? getActiveOrRecentChatRun(sessionId)
			: null)
	if (!run) return new Response(null, { status: 204 })
	if (run.sessionId && !getChatSession(run.sessionId)) return new Response(null, { status: 204 })
	if (run.sessionId && chatSessionIsLocked(run.sessionId)) error(423, "Session is locked")
	return streamChatRun(run, wantsStructuredChatStream(request), readAfterEventIndex(url))
}

function readAfterEventIndex(url: URL): number {
	const raw = url.searchParams.get("afterEventIndex")
	if (raw === null || raw.trim() === "") return -1
	const value = Number(raw)
	return Number.isSafeInteger(value) && value >= 0 ? value : -1
}

export function DELETE({ url }: RequestEvent) {
	const run = getChatRun(url.searchParams.get("runId"), url.searchParams.get("sessionId"))
	if (run?.sessionId && !getChatSession(run.sessionId)) return new Response(null, { status: 404 })
	if (!run || !abortChatRun(run)) return new Response(null, { status: 404 })
	return new Response(null, { status: 204 })
}

export async function POST({ request }: RequestEvent) {
	cleanupRecentChatRuns()
	const structured = wantsStructuredChatStream(request)
	const body = (await readJsonBody(request)) as ChatRequestBody
	const { messages, sessionId } = body
	if (!Array.isArray(messages)) error(400, "messages must be an array")

	if (!sessionId) {
		const run = createEphemeralChatRun()
		void executeChatRun(run, body)
		return streamChatRun(run, structured)
	}

	if (!getChatSession(sessionId)) error(404, "Session not found")
	if (chatSessionIsLocked(sessionId)) error(423, "Session is locked")
	if (hasRunningChatRun(sessionId)) error(409, "Chat run already in progress")

	const { run, completion } = startPersistentChatRun({ ...body, sessionId })
	void completion
	return streamChatRun(run, structured)
}

function wantsStructuredChatStream(request: Request): boolean {
	return request.headers.get(STRUCTURED_CHAT_STREAM_HEADER) === STRUCTURED_CHAT_STREAM_VALUE
}
