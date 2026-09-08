import { json, error } from "$lib/server/http-kit"
import type { RequestHandler } from "$lib/server/http-kit"
import { errorMessage, errorStatus } from "@clara/shared"
import { readJsonObjectBody } from "$lib/server/http"
import type { MessageRole } from "$lib/types/chat"
import { SessionLockedError } from "$lib/server/chat/privacy"
import {
	appendChatMessage,
	deleteChatMessages,
	loadChatMessages,
	replaceChatMessages,
	requireUnlockedChatSession,
} from "$lib/server/chat/sessions"

const VALID_ROLES: MessageRole[] = ["user", "assistant"]

function validateRole(value: unknown): MessageRole {
	if (typeof value !== "string" || !VALID_ROLES.includes(value as MessageRole)) {
		error(400, `Role must be one of: ${VALID_ROLES.join(", ")}`)
	}
	return value as MessageRole
}

function validateReplacementMessages(value: unknown): { role: MessageRole; content: unknown }[] {
	if (!Array.isArray(value)) error(400, "messages must be an array")
	return value.map((message, index) => {
		if (!message || typeof message !== "object" || Array.isArray(message)) {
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

export const GET: RequestHandler = ({ params }) => {
	try {
		if (!requireUnlockedChatSession(params.id)) error(404, "Session not found")
		return json(loadChatMessages(params.id))
	} catch (err: unknown) {
		if (err instanceof SessionLockedError) error(423, err.message)
		console.error("Failed to load messages:", errorMessage(err))
		throw err
	}
}

// Atomically replace all messages for explicit history edits and older clients.
// Server-owned compaction does not use this route.
export const PUT: RequestHandler = async ({ params, request }) => {
	try {
		if (!requireUnlockedChatSession(params.id)) error(404, "Session not found")
		const body = await readJsonObjectBody(request)
		const messages = validateReplacementMessages(body.messages)

		if (!replaceChatMessages(params.id, messages)) error(404, "Session not found")

		return json({ ok: true })
	} catch (err: unknown) {
		if (err instanceof SessionLockedError) error(423, err.message)
		if (errorStatus(err)) throw err
		console.error("Failed to replace messages:", errorMessage(err))
		throw err
	}
}

export const DELETE: RequestHandler = ({ params }) => {
	try {
		if (!requireUnlockedChatSession(params.id)) error(404, "Session not found")
		if (!deleteChatMessages(params.id)) error(404, "Session not found")

		return json({ ok: true })
	} catch (err: unknown) {
		if (err instanceof SessionLockedError) error(423, err.message)
		if (errorStatus(err)) throw err
		console.error("Failed to delete messages:", errorMessage(err))
		throw err
	}
}

export const POST: RequestHandler = async ({ params, request }) => {
	try {
		if (!requireUnlockedChatSession(params.id)) error(404, "Session not found")
		const body = await readJsonObjectBody(request)
		const role = body?.role
		const content = body?.content

		if (content === undefined) {
			error(400, "Message content is required")
		}

		const messageRole = validateRole(role)

		const result = appendChatMessage(params.id, messageRole, content)
		if (!result) error(404, "Session not found")

		return json(result)
	} catch (err: unknown) {
		if (err instanceof SessionLockedError) error(423, err.message)
		if (errorStatus(err)) throw err
		console.error("Failed to append message:", errorMessage(err))
		throw err
	}
}
