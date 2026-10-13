import { error, type RequestHandler } from "$lib/server/http-kit"
import { requireUnlockedChatSession } from "$lib/server/chat/sessions"
import { SessionLockedError } from "$lib/server/chat/privacy"

export const POST: RequestHandler = ({ params }) => {
	try {
		if (!requireUnlockedChatSession(params.id)) error(404, "Session not found")
		error(410, "Context uses a rolling window; conversation files are never compacted")
	} catch (cause) {
		if (cause instanceof SessionLockedError) error(423, cause.message)
		throw cause
	}
}
