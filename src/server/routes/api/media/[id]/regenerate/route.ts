import { error, json, type RequestHandler } from "$lib/server/http-kit"
import { readJsonObjectBody } from "$lib/server/http"
import { regenerateMedia } from "$lib/server/chat/media-generation"

export const POST: RequestHandler = async ({ params, request }) => {
	const body = await readJsonObjectBody(request)
	try {
		return json(await regenerateMedia(params.id, body.requestId), { status: 202 })
	} catch (cause) {
		error(400, cause instanceof Error ? cause.message : "Could not regenerate media")
	}
}
