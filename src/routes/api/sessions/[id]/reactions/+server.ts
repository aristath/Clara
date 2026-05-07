import { json, error } from '@sveltejs/kit'
import type { RequestHandler } from './$types'
import { stmts } from '$lib/server/core/user-db'

export const GET: RequestHandler = async ({ params }) => {
	const session = stmts.getSession.get(params.id)
	if (!session) error(404, 'Session not found')

	const rows = stmts.getSessionReactions.all(params.id) as Array<{ message_id: number; type: string }>
	const result: Record<number, string> = {}
	for (const row of rows) result[row.message_id] = row.type
	return json(result)
}
