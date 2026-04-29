import { json, error } from '@sveltejs/kit'
import type { RequestHandler } from './$types'
import { stmts } from '$lib/server/db'

export const GET: RequestHandler = async ({ params }) => {
  try {
    const session = stmts.getSession.get(params.id)
    if (!session) error(404, 'Session not found')
    return json(session)
  } catch (err: any) {
    console.error('Failed to get session:', err.message)
    throw err
  }
}

export const PUT: RequestHandler = async ({ params, request }) => {
  try {
    const body = await request.json()
    const now = Date.now()

    const existing = stmts.getSession.get(params.id)
    if (!existing) error(404, 'Session not found')

    if (body?.name !== undefined) {
      const name = typeof body.name === 'string' ? body.name : String(body.name)
      stmts.updateSessionName.run(name, now, params.id)
    }
    if (body?.agent_id !== undefined) {
      stmts.updateSessionAgent.run(body.agent_id, now, params.id)
    }

    const session = stmts.getSession.get(params.id) as { id: string; name: string; created_at: number; updated_at: number; agent_id: string | null }
    return json(session)
  } catch (err: any) {
    console.error('Failed to update session:', err.message)
    throw err
  }
}

export const DELETE: RequestHandler = async ({ params }) => {
  try {
    const existing = stmts.getSession.get(params.id)
    if (!existing) error(404, 'Session not found')

    stmts.deleteSession.run(params.id)
    return json({ ok: true })
  } catch (err: any) {
    console.error('Failed to delete session:', err.message)
    throw err
  }
}
