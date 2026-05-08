import { json, error } from '@sveltejs/kit'
import type { RequestHandler } from './$types'
import { stmts } from '$lib/server/core/user-db'
import { readJsonObjectBody } from '$lib/server/http'

const VALID_TYPES = ['heart', 'thumbs_up', 'thumbs_down'] as const
type ReactionType = (typeof VALID_TYPES)[number]

export const GET: RequestHandler = async ({ params }) => {
	const messageId = Number(params.id)
	if (!Number.isInteger(messageId)) error(400, 'Invalid message id')
	const reaction = stmts.getReaction.get(messageId) as { type: ReactionType } | undefined
	return json(reaction ?? null)
}

export const PUT: RequestHandler = async ({ params, request }) => {
	const messageId = Number(params.id)
	if (!Number.isInteger(messageId)) error(400, 'Invalid message id')

	const { type } = await readJsonObjectBody(request)
	if (!VALID_TYPES.includes(type as ReactionType)) {
		error(400, `type must be one of: ${VALID_TYPES.join(', ')}`)
	}

	if (!stmts.getMessage.get(messageId)) error(404, 'Message not found')

	stmts.upsertReaction.run(messageId, type, Date.now())
	return json({ ok: true })
}

export const DELETE: RequestHandler = async ({ params }) => {
	const messageId = Number(params.id)
	if (!Number.isInteger(messageId)) error(400, 'Invalid message id')
	stmts.deleteReaction.run(messageId)
	return json({ ok: true })
}
