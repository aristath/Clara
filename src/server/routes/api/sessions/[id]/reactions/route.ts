import { json, error } from '$lib/server/http-kit'
import type { RequestHandler } from '$lib/server/http-kit'
import { getSessionReactions } from '$lib/server/chat/sessions'

export const GET: RequestHandler = async ({ params }) => {
	const reactions = getSessionReactions(params.id)
	if (!reactions) error(404, 'Session not found')
	return json(reactions)
}
