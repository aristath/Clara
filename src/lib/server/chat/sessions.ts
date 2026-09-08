import { db, getSessionsHandle, stmts } from "../core/user-db"
import {
	displayText,
	normalizeContent,
	parseStoredContent,
	serializeContent,
	textContent,
	type MessageContent,
	type MessageRole,
} from "$lib/types/chat"
import { queueChatEmbeddingIndex } from "./search"
import { assignFallbackChatTitle, EMPTY_CHAT_TITLE, fallbackChatTitle, repairPendingChatTitles } from "./titles"
import { lockSession, publicSessionPrivacy, sessionIsLocked, SessionLockedError } from "./privacy"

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
}

export interface StoredChatMessage {
	id: number
	session_id: string
	role: string
	content: MessageContent
	created_at: number
}

export function listChatSessions(archived: boolean): SessionRow[] {
	repairPendingChatTitles(getSessionsHandle())
	const rows = (archived ? stmts.listArchivedSessions : stmts.listSessions).all() as (SessionRow & {
		latest_message: string | null
	})[]
	return rows.map(publicChatSession)
}

export function publicChatSession(session: SessionRow): SessionRow {
	const privacy = publicSessionPrivacy(session)
	return {
		id: session.id,
		name: privacy.name,
		created_at: session.created_at,
		updated_at: session.updated_at,
		agent_id: session.agent_id,
		archived_at: session.archived_at ?? null,
		name_source: session.name_source,
		latest_message:
			privacy.locked || !session.latest_message ? null : displayText(parseStoredContent(session.latest_message)),
		private: privacy.private,
		locked: privacy.locked,
	}
}

export function getPublicChatSession(id: string): SessionRow | null {
	const session = getChatSession(id)
	return session ? publicChatSession(session) : null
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
	const id = crypto.randomUUID()
	const now = Date.now()
	const explicitName = typeof name === "string" ? name.trim() : ""
	const displayName = explicitName || EMPTY_CHAT_TITLE

	stmts.insertSession.run(id, displayName, now, now, null)
	if (!explicitName) stmts.markSessionNamePending.run(id)
	return stmts.getSession.get(id) as SessionRow
}

export function getChatSession(id: string): SessionRow | null {
	return (stmts.getSession.get(id) as SessionRow | undefined) ?? null
}

export function updateChatSession(
	id: string,
	changes: { name?: string; agent_id?: string | null; archived?: boolean },
): SessionRow | null {
	const existing = getChatSession(id)
	if (!existing) return null
	if (changes.name !== undefined && sessionIsLocked(existing)) throw new SessionLockedError()

	const now = Date.now()
	if (changes.name !== undefined) {
		const nextName = changes.name.trim()
		if (nextName) {
			stmts.updateSessionManualName.run(nextName, now, id)
		} else {
			const firstUser = loadChatMessages(id).find((message) => message.role === "user")
			if (firstUser) {
				stmts.updateSessionName.run(fallbackChatTitle(displayText(firstUser.content)), now, id)
				stmts.markSessionNamePending.run(id)
				assignFallbackChatTitle(getSessionsHandle(), id, firstUser.content)
			} else {
				stmts.updateSessionName.run(EMPTY_CHAT_TITLE, now, id)
				stmts.markSessionNamePending.run(id)
			}
		}
	}
	if (changes.agent_id !== undefined) stmts.updateSessionAgent.run(changes.agent_id, now, id)
	if (changes.archived !== undefined) stmts.updateSessionArchive.run(changes.archived ? now : null, now, id)
	return getChatSession(id)
}

export function deleteChatSession(id: string): boolean {
	const existing = getChatSession(id)
	if (!existing) return false
	lockSession(id, getSessionsHandle(), false)
	stmts.deleteSession.run(id)
	return true
}

export function loadChatMessages(sessionId: string): StoredChatMessage[] {
	const rows = stmts.loadMessages.all(sessionId) as {
		id: number
		session_id: string
		role: string
		content: string
		created_at: number
	}[]
	return rows.map((message) => ({
		...message,
		content: parseStoredContent(message.content),
	}))
}

export function replaceChatMessages(sessionId: string, messages: { role: MessageRole; content: unknown }[]): boolean {
	if (!getChatSession(sessionId)) return false

	const now = Date.now()
	db.transaction(() => {
		stmts.deleteMessages.run(sessionId)
		for (const message of messages) {
			stmts.insertMessage.run(sessionId, message.role, serializeContent(normalizeContent(message.content)), now)
		}
		stmts.bumpSession.run(now, sessionId)
	})()
	const firstUser = messages.find((message) => message.role === "user")
	if (firstUser) assignFallbackChatTitle(getSessionsHandle(), sessionId, firstUser.content)
	queueChatEmbeddingIndex()
	return true
}

/**
 * Replace a session transcript and create the assistant row that an active run
 * will stream into as one SQLite transaction. This prevents compaction from
 * committing a replacement that leaves the run anchored to a deleted row.
 */
export function replaceChatMessagesWithAssistantAnchor(
	sessionId: string,
	messages: { role: MessageRole; content: unknown }[],
): number | null {
	if (!getChatSession(sessionId)) return null

	const now = Date.now()
	const assistantMessageId = db.transaction(() => {
		stmts.deleteMessages.run(sessionId)
		for (const message of messages) {
			stmts.insertMessage.run(sessionId, message.role, serializeContent(normalizeContent(message.content)), now)
		}
		const inserted = stmts.insertMessage.run(sessionId, "assistant", serializeContent(textContent("")), now)
		stmts.bumpSession.run(now, sessionId)
		return inserted.lastInsertRowid as number
	})()
	return assistantMessageId
}

export function deleteChatMessages(sessionId: string): boolean {
	if (!getChatSession(sessionId)) return false

	const now = Date.now()
	db.transaction(() => {
		stmts.deleteMessages.run(sessionId)
		stmts.bumpSession.run(now, sessionId)
	})()
	queueChatEmbeddingIndex()
	return true
}

export function appendChatMessage(
	sessionId: string,
	role: MessageRole,
	content: unknown,
): { id: number; created_at: number } | null {
	if (!getChatSession(sessionId)) return null

	const now = Date.now()
	const result = db.transaction(() => {
		const inserted = stmts.insertMessage.run(sessionId, role, serializeContent(normalizeContent(content)), now)
		stmts.bumpSession.run(now, sessionId)
		return inserted
	})()
	if (role === "user") assignFallbackChatTitle(getSessionsHandle(), sessionId, content)
	queueChatEmbeddingIndex()

	return { id: result.lastInsertRowid as number, created_at: now }
}

export function getSessionReactions(sessionId: string): Record<number, string> | null {
	if (!getChatSession(sessionId)) return null
	const rows = stmts.getSessionReactions.all(sessionId) as { message_id: number; type: string }[]
	const result: Record<number, string> = {}
	for (const row of rows) result[row.message_id] = row.type
	return result
}

export function getMessageReaction(messageId: number): { type: string } | null {
	return (stmts.getReaction.get(messageId) as { type: string } | undefined) ?? null
}

export function setMessageReaction(messageId: number, type: string): boolean {
	if (!stmts.getMessage.get(messageId)) return false
	stmts.upsertReaction.run(messageId, type, Date.now())
	return true
}

export function deleteMessageReaction(messageId: number): void {
	stmts.deleteReaction.run(messageId)
}
