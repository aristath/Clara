import { chatStore } from "$lib/server/chat/file-store"
import { isInternalSessionMetadata } from "$lib/server/chat/internal-sessions"
import { error, type RequestEvent } from "$lib/server/http-kit"
import {
	cleanupRecentChatRuns,
	createEphemeralChatRun,
	executeChatRun,
	hasRunningChatRun,
	streamChatRun,
	startPersistentChatRun,
	type ChatRequestBody,
} from "$lib/server/chat/runner"
import { readJsonBody } from "$lib/server/http"
import { chatSessionIsLocked, getChatSession } from "$lib/server/chat/sessions"

export async function POST({ request }: RequestEvent) {
	await cleanupRecentChatRuns()
	const body = (await readJsonBody(request)) as ChatRequestBody
	// Scheduling provenance belongs to the server-side follow-up dispatcher.
	delete body.followUp
	const { messages, sessionId } = body
	if (!Array.isArray(messages)) error(400, "messages must be an array")

	const anchorMessageId = body.newThoughtMessageId
	if (anchorMessageId !== undefined && (!Number.isSafeInteger(anchorMessageId) || anchorMessageId < 1 || !sessionId))
		error(400, "A new thought requires a session and a positive message ID")

	if (!sessionId) {
		const run = await createEphemeralChatRun()
		void executeChatRun(run, body)
		return streamChatRun(run)
	}

	if (!getChatSession(sessionId)) error(404, "Session not found")
	if (chatSessionIsLocked(sessionId)) error(423, "Session is locked")
	if (hasRunningChatRun(sessionId)) error(409, "Chat run already in progress")

	if (anchorMessageId !== undefined) {
		const session = getChatSession(sessionId)!
		if (isInternalSessionMetadata(session.meta) || session.archived_at)
			error(400, "New thoughts are available in normal, unarchived chats")
		const last = chatStore().messages(sessionId).at(-1)
		if (last?.id !== anchorMessageId || last.role !== "assistant" || last.state !== "final")
			error(409, "The last message must be Clara's completed response; refresh the chat")
	}
	const { run, completion } = await startPersistentChatRun({ ...body, sessionId })
	void completion
	return streamChatRun(run)
}
