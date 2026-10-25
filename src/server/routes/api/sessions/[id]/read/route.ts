import { isInternalSessionMetadata } from "$lib/server/chat/internal-sessions"
import { error, json, type RequestHandler } from "$lib/server/http-kit"
import { readJsonObjectBody } from "$lib/server/http"
import { chatStore } from "$lib/server/chat/file-store"
import { acknowledgeReplies } from "$lib/server/chat/read-state"
import { publicChatSession, requireUnlockedChatSession } from "$lib/server/chat/sessions"
import { SessionLockedError } from "$lib/server/chat/privacy"

export const POST: RequestHandler = async ({ params, request }) => {
	try {
		const body = await readJsonObjectBody(request)
		const session = requireUnlockedChatSession(params.id)
		if (!session || isInternalSessionMetadata(session.meta)) error(404, "Session not found")
		if (!Array.isArray(body.messages)) error(400, "messages must be an array of read receipts")
		const receipts = body.messages.map((value: unknown) => {
			if (!value || typeof value !== "object" || Array.isArray(value)) error(400, "Invalid read receipt")
			const item = value as Record<string, unknown>
			if (
				!Number.isSafeInteger(item.id) ||
				Number(item.id) < 1 ||
				typeof item.token !== "string" ||
				!/^[a-f0-9]{64}$/.test(item.token)
			)
				error(400, "Invalid read receipt")
			return { id: item.id as number, token: item.token }
		})
		const store = chatStore()
		const read = acknowledgeReplies(store.directory, params.id, store.messages(params.id), receipts, store.userId)
		return json({ session: publicChatSession(session), read })
	} catch (cause) {
		if (cause instanceof SessionLockedError) error(423, cause.message)
		throw cause
	}
}
