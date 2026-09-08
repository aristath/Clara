import { error, json } from "$lib/server/http-kit"
import type { RequestHandler } from "$lib/server/http-kit"
import { readJsonObjectBody } from "$lib/server/http"
import { getPublicChatSession } from "$lib/server/chat/sessions"
import { lockSession, unlockSession } from "$lib/server/chat/privacy"

export const POST: RequestHandler = async ({ params, request }) => {
	const body = await readJsonObjectBody(request)
	if (typeof body.password !== "string") error(400, "Password is required")
	const result = unlockSession(params.id, body.password)
	if (result === "not_found") error(404, "Session not found")
	if (result === "invalid") error(401, "Incorrect password")
	return json(getPublicChatSession(params.id))
}

export const DELETE: RequestHandler = ({ params }) => {
	if (!getPublicChatSession(params.id)) error(404, "Session not found")
	lockSession(params.id)
	return json(getPublicChatSession(params.id))
}
