import { json } from "$lib/server/http-kit"
import type { RequestHandler } from "$lib/server/http-kit"
import { errorMessage } from "@clara/shared"
import { readJsonObjectBody } from "$lib/server/http"
import { createChatSession, listChatSessions, publicChatSession } from "$lib/server/chat/sessions"

export const GET: RequestHandler = ({ url }) => {
	try {
		const archived = url.searchParams.get("archived") === "1" || url.searchParams.get("archived") === "true"
		const listeningOnly = ["1", "true"].includes(url.searchParams.get("listening") ?? "")
		const requestedLimit = Number(url.searchParams.get("limit"))
		const limit = Number.isFinite(requestedLimit) && requestedLimit >= 1 ? Math.floor(requestedLimit) : undefined
		const sessions = listChatSessions(archived, limit === undefined ? undefined : limit + 1, listeningOnly)
		return json(limit === undefined ? sessions : sessions.slice(0, limit), {
			headers: { "X-Clara-Has-More": String(limit !== undefined && sessions.length > limit) },
		})
	} catch (err: unknown) {
		console.error("Failed to list sessions:", errorMessage(err))
		throw err
	}
}

export const POST: RequestHandler = async ({ request }) => {
	try {
		const body = await readJsonObjectBody(request)
		return json(publicChatSession(createChatSession(body?.name)), { status: 201 })
	} catch (err: unknown) {
		console.error("Failed to create session:", errorMessage(err))
		throw err
	}
}
