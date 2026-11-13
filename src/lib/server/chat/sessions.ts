import { conversationApplication } from "./application-engine.ts"
import { type ChatBrain } from "../../../../apps/clara-ui/src/browser/index.js"
import { chatStore } from "./file-store"
import type { MessageContent, MessageRole } from "$lib/types/chat"
import { repairPendingChatTitles } from "./titles"
import { sessionIsLocked, SessionLockedError } from "./privacy"
import type { VoiceListeningMode } from "../../../../apps/clara-ui/src/browser/index.js"
import { mutateConversation } from "./mutation-engine.ts"
export interface SessionRow {
	id: string
	name: string
	created_at: number
	updated_at: number
	agent_id: string | null
	archived_at?: number | null
	latest_message?: string | null
	name_source?: string
	meta?: string
	private?: boolean
	locked?: boolean
	listening_mode?: VoiceListeningMode
	advanced_tools_enabled?: boolean
	reasoning_effort?: string | null
	chat_brain?: ChatBrain
	history_error?: string
	unread?: boolean
}

export interface StoredChatMessage {
	id: number
	request_id?: string
	session_id: string
	role: string
	content: MessageContent
	created_at: number
}

export function listChatSessions(archived: boolean, limit?: number, listeningOnly = false): SessionRow[] {
	repairPendingChatTitles(chatStore())
	return conversationApplication("list", { archived, limit, listeningOnly })
}
export function getPublicChatSession(id: string): SessionRow | null {
	return conversationApplication("get-public", { sessionId: id })
}

export function requireUnlockedChatSession(id: string): SessionRow | null {
	const session = getChatSession(id)
	if (session && sessionIsLocked(session)) throw new SessionLockedError()
	return session
}

export function chatSessionIsLocked(id: string): boolean {
	const session = getChatSession(id)
	return session ? sessionIsLocked(session) : false
}

export function createChatSession(name: unknown): SessionRow {
	const store = chatStore()
	const id = crypto.randomUUID()
	mutateConversation(store, "create", { sessionId: id, name })
	return store.session(id)!
}
export function getChatSession(id: string): SessionRow | null {
	return conversationApplication("session", { sessionId: id })
}
export function updateChatSession(
	id: string,
	changes: {
		name?: string
		agent_id?: string | null
		archived?: boolean
		listening_mode?: VoiceListeningMode
		advanced_tools_enabled?: boolean
		reasoning_effort?: string | null
		chat_brain?: ChatBrain
	},
): SessionRow | null {
	try {
		if (!mutateConversation(chatStore(), "session-update", { sessionId: id, changes, foreground: true }))
			return null
	} catch (cause) {
		if (cause instanceof Error && cause.message === "Session is locked") throw new SessionLockedError()
		throw cause
	}

	return getChatSession(id)
}
export function loadChatMessages(sessionId: string): StoredChatMessage[] {
	return conversationApplication("messages", { sessionId })
}
export function appendChatMessage(
	sessionId: string,
	role: MessageRole,
	content: unknown,
): { id: number; created_at: number } | null {
	const message = chatStore().appendMessage(sessionId, role, content, { fallbackTitle: true })
	if (!message) return null
	return { id: message.id, created_at: message.created_at }
}
export function getSessionReactions(sessionId: string): Record<number, string> | null {
	if (!getChatSession(sessionId)) return null
	return conversationApplication("reactions", { sessionId })
}
export function getMessageReaction(messageId: number): { type: string } | null {
	return mutateConversation(chatStore(), "reaction-read", { messageId })
}
export function setMessageReaction(messageId: number, type: string): boolean {
	return mutateConversation(chatStore(), "reaction", { messageId, type })
}
export function deleteMessageReaction(messageId: number): void {
	mutateConversation(chatStore(), "reaction", { messageId, remove: true })
}
