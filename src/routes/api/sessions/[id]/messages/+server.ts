import { json, error } from '@sveltejs/kit'
import type { RequestHandler } from './$types'
import { db, stmts } from '$lib/server/core/user-db'
import { normalizeContent, parseStoredContent, serializeContent } from '$lib/types/chat'
import { queueChatEmbeddingIndex } from '$lib/server/chat/search'
import { errorMessage, errorStatus } from '$lib/errors'
import { readJsonObjectBody } from '$lib/server/http'
import type { MessageRole } from '$lib/types/chat'

const VALID_ROLES: MessageRole[] = ['user', 'assistant']

function validateRole(value: unknown): MessageRole {
  if (typeof value !== 'string' || !VALID_ROLES.includes(value as MessageRole)) {
    error(400, `Role must be one of: ${VALID_ROLES.join(', ')}`)
  }
  return value as MessageRole
}

function validateReplacementMessages(value: unknown): Array<{ role: MessageRole; content: unknown }> {
  if (!Array.isArray(value)) error(400, "messages must be an array")
  return value.map((message, index) => {
    if (!message || typeof message !== 'object' || Array.isArray(message)) {
      error(400, `messages[${index}] must be an object`)
    }
    const record = message as Record<string, unknown>
    if (record.content === undefined) error(400, `messages[${index}].content is required`)
    return {
      role: validateRole(record.role),
      content: record.content,
    }
  })
}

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
    const body = await readJsonObjectBody(request)
    const messages = validateReplacementMessages(body.messages)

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
    const body = await readJsonObjectBody(request)
    const role = body?.role
    const content = body?.content

    if (content === undefined) {
      error(400, 'Message content is required')
    }

    const messageRole = validateRole(role)

    const existing = stmts.getSession.get(params.id)
    if (!existing) error(404, 'Session not found')

    const now = Date.now()
    const result = db.transaction(() => {
      const r = stmts.insertMessage.run(params.id, messageRole, serializeContent(normalizeContent(content)), now)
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
