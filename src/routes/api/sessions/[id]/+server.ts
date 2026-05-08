import { json, error } from '@sveltejs/kit'
import type { RequestHandler } from './$types'
import { stmts } from '$lib/server/core/user-db'
import { errorMessage, errorStatus } from '$lib/errors'
import { readJsonObjectBody } from '$lib/server/http'

export const GET: RequestHandler = async ({ params }) => {
  try {
    const session = stmts.getSession.get(params.id)
    if (!session) error(404, 'Session not found')
    return json(session)
  } catch (err: unknown) {
    if (errorStatus(err)) throw err
    console.error('Failed to get session:', errorMessage(err))
    throw err
  }
}

export const PUT: RequestHandler = async ({ params, request }) => {
  try {
    const body = await readJsonObjectBody(request)
    const now = Date.now()

    const existing = stmts.getSession.get(params.id)
    if (!existing) error(404, 'Session not found')

    if (body?.name !== undefined) {
      if (typeof body.name !== 'string') {
        error(400, 'name must be a string')
      }
      stmts.updateSessionName.run(body.name, now, params.id)
    }
    if (body?.agent_id !== undefined) {
      if (body.agent_id !== null && typeof body.agent_id !== 'string') {
        error(400, 'agent_id must be a string or null')
      }
      stmts.updateSessionAgent.run(body.agent_id, now, params.id)
    }
    if (body?.archived !== undefined) {
      if (typeof body.archived !== 'boolean') {
        error(400, 'archived must be a boolean')
      }
      stmts.updateSessionArchive.run(body.archived ? now : null, now, params.id)
    }

    const session = stmts.getSession.get(params.id) as { id: string; name: string; created_at: number; updated_at: number; agent_id: string | null; archived_at: number | null }
    return json(session)
  } catch (err: unknown) {
    if (errorStatus(err)) throw err
    console.error('Failed to update session:', errorMessage(err))
    throw err
  }
}

export const DELETE: RequestHandler = async ({ params }) => {
  try {
    const existing = stmts.getSession.get(params.id)
    if (!existing) error(404, 'Session not found')

    stmts.deleteSession.run(params.id)
    return json({ ok: true })
  } catch (err: unknown) {
    if (errorStatus(err)) throw err
    console.error('Failed to delete session:', errorMessage(err))
    throw err
  }
}
