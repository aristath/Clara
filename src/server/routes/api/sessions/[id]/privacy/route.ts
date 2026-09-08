import { error, json } from "$lib/server/http-kit"
import type { RequestHandler } from "$lib/server/http-kit"
import { readJsonObjectBody } from "$lib/server/http"
import { getPublicChatSession } from "$lib/server/chat/sessions"
import { makeSessionPublic, markSessionPrivate, SessionLockedError } from "$lib/server/chat/privacy"

export const POST: RequestHandler = async ({ params, request }) => {
	try {
		const body = await readJsonObjectBody(request)
		if (typeof body.password !== "string" || !body.password) error(400, "Password is required")
		if (!markSessionPrivate(params.id, body.password)) error(404, "Session not found")
		return json(getPublicChatSession(params.id))
	} catch (err) {
		if (err instanceof SessionLockedError) error(423, err.message)
		throw err
	}
}

export const DELETE: RequestHandler = ({ params }) => {
	try {
		if (!makeSessionPublic(params.id)) error(404, "Session not found")
		return json(getPublicChatSession(params.id))
	} catch (err) {
		if (err instanceof SessionLockedError) error(423, err.message)
		throw err
	}
}
