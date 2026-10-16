import { json, error } from "$lib/server/http-kit"
import type { RequestHandler } from "$lib/server/http-kit"
import { errorMessage, errorStatus } from "@clara/shared"
import { readJsonObjectBody } from "$lib/server/http"
import type { MessageRole } from "$lib/types/chat"
import { SessionLockedError } from "$lib/server/chat/privacy"
import {
	appendChatMessage,
	deleteChatMessages,
	editAssistantMessage,
	loadChatMessages,
	getSessionReactions,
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

function validateReplacementMessages(value: unknown): { id?: number; role: MessageRole; content: unknown }[] {
	if (!Array.isArray(value)) error(400, "messages must be an array")
	return value.map((message, index) => {
		if (!message || typeof message !== "object" || Array.isArray(message)) {
			error(400, `messages[${index}] must be an object`)
		}
		const record = message as Record<string, unknown>
		if (record.content === undefined) error(400, `messages[${index}].content is required`)
		if (record.id !== undefined && (!Number.isSafeInteger(record.id) || Number(record.id) < 1))
			error(400, `messages[${index}].id must be a positive integer`)
		return {
			...(record.id !== undefined ? { id: record.id as number } : {}),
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
// Explicit transcript replacement; rolling context never rewrites history.
export const PUT: RequestHandler = async ({ params, request }) => {
	try {
		if (!requireUnlockedChatSession(params.id)) error(404, "Session not found")
		const body = await readJsonObjectBody(request)
		const messages = validateReplacementMessages(body.messages)
		if (
			body.expectedLastMessageId !== undefined &&
			body.expectedLastMessageId !== null &&
			(!Number.isSafeInteger(body.expectedLastMessageId) || Number(body.expectedLastMessageId) < 1)
		)
			error(400, "expectedLastMessageId must be a positive integer or null")

		if (!replaceChatMessages(params.id, messages, body.expectedLastMessageId as number | null | undefined))
			error(404, "Session not found")

		// Return the saved rows, including canonical background results and original identity.
		// Clients must not need another successful HTTP request to commit the visible edit.
		return json({
			ok: true,
			messages: loadChatMessages(params.id),
			reactions: getSessionReactions(params.id) ?? {},
		})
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

// Correct assistant text without truncating history or starting a new generation.
export const PATCH: RequestHandler = async ({ params, request }) => {
	try {
		if (!requireUnlockedChatSession(params.id)) error(404, "Session not found")
		const body = await readJsonObjectBody(request)
		if (!Number.isSafeInteger(body.messageId) || Number(body.messageId) < 1)
			error(400, "messageId must be a positive integer")
		if (!Array.isArray(body.edits) || !body.edits.length) error(400, "edits must be a non-empty array")
		const indices = new Set<number>()
		const edits = body.edits.map((value: unknown) => {
			if (!value || typeof value !== "object" || Array.isArray(value)) error(400, "Each edit must be an object")
			const edit = value as Record<string, unknown>
			if (!Number.isSafeInteger(edit.partIndex) || Number(edit.partIndex) < 0)
				error(400, "partIndex must be a non-negative integer")
			if (typeof edit.expectedText !== "string" || typeof edit.text !== "string")
				error(400, "expectedText and text must be strings")
			const partIndex = edit.partIndex as number
			if (indices.has(partIndex)) error(400, "Each text part may only be edited once")
			indices.add(partIndex)
			return { partIndex, expectedText: edit.expectedText, text: edit.text }
		})
		if (!editAssistantMessage(params.id, body.messageId as number, edits)) error(404, "Message not found")
		return json({
			ok: true,
			messages: loadChatMessages(params.id),
			reactions: getSessionReactions(params.id) ?? {},
		})
	} catch (err: unknown) {
		if (err instanceof SessionLockedError) error(423, err.message)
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
