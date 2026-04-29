import { json, error } from '@sveltejs/kit'
import type { RequestHandler } from './$types'
import { stmts } from '$lib/server/db'

export const GET: RequestHandler = async ({ params }) => {
  try {
    const messages = stmts.loadMessages.all(params.id) as Array<{
      id: number
      session_id: string
      role: string
      content: string
      created_at: number
    }>
    return json(messages)
  } catch (err: any) {
    console.error('Failed to load messages:', err.message)
    throw err
  }
}

export const POST: RequestHandler = async ({ params, request }) => {
  try {
    const body = await request.json()
    const role = body?.role
    const content = body?.content

    if (typeof content !== 'string') {
      error(400, 'Message content must be a string')
    }

    const validRoles = ['user', 'assistant']
    if (typeof role !== 'string' || !validRoles.includes(role)) {
      error(400, `Role must be one of: ${validRoles.join(', ')}`)
    }

    const existing = stmts.getSession.get(params.id)
    if (!existing) error(404, 'Session not found')

    const now = Date.now()
    const result = stmts.insertMessage.run(params.id, role, content, now)

    return json({ id: result.lastInsertRowid as number, created_at: now })
  } catch (err: any) {
    if (err.status) throw err
    console.error('Failed to append message:', err.message)
    throw err
  }
}
