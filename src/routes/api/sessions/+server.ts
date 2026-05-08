import { json } from '@sveltejs/kit'
import type { RequestHandler } from './$types'
import { stmts } from '$lib/server/core/user-db'
import { displayText, parseStoredContent } from '$lib/types/chat'
import { errorMessage } from '$lib/errors'
import { readJsonObjectBody } from '$lib/server/http'

export const GET: RequestHandler = ({ url }) => {
  try {
    const archived = url.searchParams.get('archived') === '1'
      || url.searchParams.get('archived') === 'true'
    const sessions = (archived ? stmts.listArchivedSessions : stmts.listSessions).all() as Array<{
      id: string
      name: string
      created_at: number
      updated_at: number
      agent_id: string | null
      archived_at: number | null
      latest_message: string | null
    }>
    return json(sessions.map((session) => ({
      ...session,
      latest_message: session.latest_message ? displayText(parseStoredContent(session.latest_message)) : null,
    })))
  } catch (err: unknown) {
    console.error('Failed to list sessions:', errorMessage(err))
    throw err
  }
}

export const POST: RequestHandler = async ({ request }) => {
  try {
    const body = await readJsonObjectBody(request)
    const name = body?.name
    const id = crypto.randomUUID()
    const now = Date.now()
    const displayName = (typeof name === 'string' && name.trim().length > 0)
      ? name.trim()
      : 'New chat'

    stmts.insertSession.run(id, displayName, now, now, null)

    const session = stmts.getSession.get(id) as { id: string; name: string; created_at: number; updated_at: number; agent_id: string | null }
    return json(session, { status: 201 })
  } catch (err: unknown) {
    console.error('Failed to create session:', errorMessage(err))
    throw err
  }
}
