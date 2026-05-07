import { json, error } from '@sveltejs/kit'
import type { RequestHandler } from './$types'
import { db, stmts } from '$lib/server/core/user-db'
import { normalizeContent, parseStoredContent, serializeContent } from '$lib/types/chat'
import { queueChatEmbeddingIndex } from '$lib/server/chat/search'
import { errorMessage, errorStatus } from '$lib/errors'

export const GET: RequestHandler = async ({ params }) => {
  try {
    const messages = stmts.loadMessages.all(params.id) as Array<{
      id: number
      session_id: string
      role: string
      content: string
      created_at: number
    }>
    return json(messages.map((m) => ({
      ...m,
      content: parseStoredContent(m.content),
    })))
  } catch (err: unknown) {
    console.error('Failed to load messages:', errorMessage(err))
    throw err
  }
}

// Atomically replace all messages for a session (used after context compaction)
export const PUT: RequestHandler = async ({ params, request }) => {
  try {
    const { messages } = await request.json() as { messages: { role: string; content: unknown }[] }
    if (!Array.isArray(messages)) error(400, "messages must be an array")

    const session = stmts.getSession.get(params.id)
    if (!session) error(404, "Session not found")

    const now = Date.now()
    db.transaction(() => {
      stmts.deleteMessages.run(params.id)
      for (const m of messages) {
        stmts.insertMessage.run(params.id, m.role, serializeContent(normalizeContent(m.content)), now)
      }
      stmts.bumpSession.run(now, params.id)
    })()
    queueChatEmbeddingIndex()

    return json({ ok: true })
  } catch (err: unknown) {
    if (errorStatus(err)) throw err
    console.error("Failed to replace messages:", errorMessage(err))
    throw err
  }
}

export const POST: RequestHandler = async ({ params, request }) => {
  try {
    const body = await request.json()
    const role = body?.role
    const content = body?.content

    if (content === undefined) {
      error(400, 'Message content is required')
    }

    const validRoles = ['user', 'assistant']
    if (typeof role !== 'string' || !validRoles.includes(role)) {
      error(400, `Role must be one of: ${validRoles.join(', ')}`)
    }

    const existing = stmts.getSession.get(params.id)
    if (!existing) error(404, 'Session not found')

    const now = Date.now()
    const result = db.transaction(() => {
      const r = stmts.insertMessage.run(params.id, role, serializeContent(normalizeContent(content)), now)
      stmts.bumpSession.run(now, params.id)
      return r
    })()
    queueChatEmbeddingIndex()

    return json({ id: result.lastInsertRowid as number, created_at: now })
  } catch (err: unknown) {
    if (errorStatus(err)) throw err
    console.error('Failed to append message:', errorMessage(err))
    throw err
  }
}
