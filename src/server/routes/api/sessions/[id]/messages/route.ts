import { json, error } from '$lib/server/http-kit'
import type { RequestHandler } from '$lib/server/http-kit'
import { errorMessage, errorStatus } from '$lib/errors'
import { readJsonObjectBody } from '$lib/server/http'
import type { MessageRole } from '$lib/types/chat'
import { appendChatMessage, deleteChatMessages, loadChatMessages, replaceChatMessages } from '$lib/server/chat/sessions'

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
    return json(loadChatMessages(params.id))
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

    if (!replaceChatMessages(params.id, messages)) error(404, "Session not found")

    return json({ ok: true })
  } catch (err: unknown) {
    if (errorStatus(err)) throw err
    console.error("Failed to replace messages:", errorMessage(err))
    throw err
  }
}

export const DELETE: RequestHandler = async ({ params }) => {
	try {
		if (!deleteChatMessages(params.id)) error(404, "Session not found")

		return json({ ok: true })
	} catch (err: unknown) {
		if (errorStatus(err)) throw err
		console.error("Failed to delete messages:", errorMessage(err))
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

    const result = appendChatMessage(params.id, messageRole, content)
    if (!result) error(404, 'Session not found')

    return json(result)
  } catch (err: unknown) {
    if (errorStatus(err)) throw err
    console.error('Failed to append message:', errorMessage(err))
    throw err
  }
}
