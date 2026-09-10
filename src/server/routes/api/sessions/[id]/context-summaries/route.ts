import { error, json, type RequestHandler } from "$lib/server/http-kit"
import { loadActiveContextSummaries } from "$lib/server/chat/context-store"
import { requireUnlockedChatSession } from "$lib/server/chat/sessions"
import { SessionLockedError } from "$lib/server/chat/privacy"

export const GET: RequestHandler = ({ params }) => {
	try {
		if (!requireUnlockedChatSession(params.id)) error(404, "Session not found")
		return json(loadActiveContextSummaries(params.id))
	} catch (cause) {
		if (cause instanceof SessionLockedError) error(423, cause.message)
		throw cause
	}
}
