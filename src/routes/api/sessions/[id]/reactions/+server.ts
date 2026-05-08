import { json, error } from '@sveltejs/kit'
import type { RequestHandler } from './$types'
import { getSessionReactions } from '$lib/server/chat/sessions'

export const GET: RequestHandler = async ({ params }) => {
	const reactions = getSessionReactions(params.id)
	if (!reactions) error(404, 'Session not found')
	return json(reactions)
}
