import { json, error } from '$lib/server/http-kit'
import type { RequestHandler } from '$lib/server/http-kit'
import { readJsonObjectBody } from '$lib/server/http'
import { deleteMessageReaction, getMessageReaction, setMessageReaction } from '$lib/server/chat/sessions'

const VALID_TYPES = ['heart', 'thumbs_up', 'thumbs_down'] as const
type ReactionType = (typeof VALID_TYPES)[number]

export const GET: RequestHandler = async ({ params }) => {
	const messageId = Number(params.id)
	if (!Number.isInteger(messageId)) error(400, 'Invalid message id')
	return json(getMessageReaction(messageId))
}

export const PUT: RequestHandler = async ({ params, request }) => {
	const messageId = Number(params.id)
	if (!Number.isInteger(messageId)) error(400, 'Invalid message id')

	const { type } = await readJsonObjectBody(request)
	if (!VALID_TYPES.includes(type as ReactionType)) {
		error(400, `type must be one of: ${VALID_TYPES.join(', ')}`)
	}

	if (!setMessageReaction(messageId, type as ReactionType)) error(404, 'Message not found')
	return json({ ok: true })
}

export const DELETE: RequestHandler = async ({ params }) => {
	const messageId = Number(params.id)
	if (!Number.isInteger(messageId)) error(400, 'Invalid message id')
	deleteMessageReaction(messageId)
	return json({ ok: true })
}
