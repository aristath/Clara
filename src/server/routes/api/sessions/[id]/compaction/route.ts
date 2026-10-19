import { error, json, type RequestHandler } from "$lib/server/http-kit"
import { requireUnlockedChatSession } from "$lib/server/chat/sessions"
import { SessionLockedError } from "$lib/server/chat/privacy"
import { chatStore } from "$lib/server/chat/file-store"
import { queueChatCompaction } from "$lib/server/chat/compaction-service"

export const POST: RequestHandler = ({ params }) => {
	try {
		if (!requireUnlockedChatSession(params.id)) error(404, "Session not found")
		return json(
			{ queued: queueChatCompaction(chatStore(), params.id) },
			{ status: 202, headers: { "Cache-Control": "no-store" } },
		)
	} catch (cause) {
		if (cause instanceof SessionLockedError) error(423, cause.message)
		throw cause
	}
}
