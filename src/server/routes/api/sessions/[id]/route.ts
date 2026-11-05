import { loadDeviceSettings } from "$lib/server/core/settings"
import { json, error } from "$lib/server/http-kit"
import type { RequestHandler } from "$lib/server/http-kit"
import { errorMessage, errorStatus, chatReasoningOptions } from "@clara/shared"
import { readJsonObjectBody } from "$lib/server/http"
import {
	deleteChatSession,
	getChatSession,
	getPublicChatSession,
	publicChatSession,
	updateChatSession,
} from "$lib/server/chat/sessions"
import { configureVoiceListener } from "$lib/server/audio/voice-listener"
import type { ChatBrain, VoiceListeningMode } from "@clara/shared"
import { SessionLockedError } from "$lib/server/chat/privacy"

export const GET: RequestHandler = ({ params }) => {
	try {
		const session = getPublicChatSession(params.id)
		if (!session) error(404, "Session not found")
		return json(session)
	} catch (err: unknown) {
		if (errorStatus(err)) throw err
		console.error("Failed to get session:", errorMessage(err))
		throw err
	}
}

export const PUT: RequestHandler = async ({ params, request }) => {
	try {
		const body = await readJsonObjectBody(request)
		const existing = getChatSession(params.id)
		if (!existing) error(404, "Session not found")

		const changes: {
			name?: string
			agent_id?: string | null
			archived?: boolean
			listening_mode?: VoiceListeningMode
			advanced_tools_enabled?: boolean
			reasoning_effort?: string | null
			chat_brain?: ChatBrain
		} = {}
		if (body.chat_brain !== undefined) {
			if (body.chat_brain !== "normal" && body.chat_brain !== "subconscious")
				error(400, "chat_brain must be normal or subconscious")
			changes.chat_brain = body.chat_brain
		}
		if (body.reasoning_effort !== undefined) {
			const { levels } = chatReasoningOptions(loadDeviceSettings())
			if (
				body.reasoning_effort !== null &&
				(typeof body.reasoning_effort !== "string" || !levels.includes(body.reasoning_effort))
			)
				error(400, "reasoning_effort must be off, a configured level, or null")
			changes.reasoning_effort = body.reasoning_effort
		}
		if (body.advanced_tools_enabled !== undefined) {
			if (typeof body.advanced_tools_enabled !== "boolean") error(400, "advanced_tools_enabled must be a boolean")
			changes.advanced_tools_enabled = body.advanced_tools_enabled
		}
		if (body.listening_mode !== undefined) {
			if (!["disabled", "wake", "always-on"].includes(body.listening_mode as string))
				error(400, "listening_mode must be disabled, wake or always-on")
			if (
				body.listening_mode !== "disabled" &&
				(body.archived === true || (existing.archived_at && body.archived !== false))
			)
				error(400, "Unarchive this chat before enabling listening")
			changes.listening_mode = body.listening_mode as VoiceListeningMode
		}
		if (body?.name !== undefined) {
			if (typeof body.name !== "string") {
				error(400, "name must be a string")
			}
			changes.name = body.name.trim()
		}
		if (body?.agent_id !== undefined) {
			if (body.agent_id !== null && typeof body.agent_id !== "string") {
				error(400, "agent_id must be a string or null")
			}
			changes.agent_id = body.agent_id
		}
		if (body?.archived !== undefined) {
			if (typeof body.archived !== "boolean") {
				error(400, "archived must be a boolean")
			}
			changes.archived = body.archived
		}

		const session = updateChatSession(params.id, changes)
		if (!session) error(404, "Session not found")
		if (changes.listening_mode !== undefined || changes.archived !== undefined) await configureVoiceListener()
		return json(publicChatSession(session))
	} catch (err: unknown) {
		if (err instanceof SessionLockedError) error(423, err.message)
		if (errorStatus(err)) throw err
		console.error("Failed to update session:", errorMessage(err))
		throw err
	}
}

export const DELETE: RequestHandler = async ({ params }) => {
	try {
		if (!(await deleteChatSession(params.id))) error(404, "Session not found")
		return json({ ok: true })
	} catch (err: unknown) {
		if (errorStatus(err)) throw err
		console.error("Failed to delete session:", errorMessage(err))
		throw err
	}
}
