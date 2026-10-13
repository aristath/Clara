import { db, getSessionsHandle, stmts } from "../core/user-db"
import {
	displayText,
	normalizeContent,
	parseStoredContent,
	serializeContent,
	type MessageContent,
	type MessageRole,
} from "$lib/types/chat"
import { queueChatEmbeddingIndex } from "./search"
import { assignFallbackChatTitle, EMPTY_CHAT_TITLE, fallbackChatTitle, repairPendingChatTitles } from "./titles"
import { lockSession, publicSessionPrivacy, sessionIsLocked, SessionLockedError } from "./privacy"
import { isSystemNotificationsSession } from "../notifications/constants"
import { isAutonomySessionMetadata } from "./internal-sessions"
import { chatVoiceSettings } from "./voice-settings"
import { parseSessionMetadata } from "./privacy"
import type { VoiceListeningMode } from "@clara/shared"
import { sessionAdvancedToolsEnabled } from "./advanced-tools"
import { GoalStore } from "./goals"
import { abortChatRun, getActiveOrRecentChatRun } from "./run-state"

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
}

export interface StoredChatMessage {
	id: number
	request_id?: string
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
	const effort = parseSessionMetadata(session.meta).reasoning_effort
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
		...chatVoiceSettings(session),
		advanced_tools_enabled: sessionAdvancedToolsEnabled(session.id),
		reasoning_effort: typeof effort === "string" ? effort : null,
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
	if (isSystemNotificationsSession(id)) return null
	const session = (stmts.getSession.get(id) as SessionRow | undefined) ?? null
	return session && !isAutonomySessionMetadata(session.meta) ? session : null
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
	},
): SessionRow | null {
	const existing = getChatSession(id)
	if (!existing) return null
	if (
		(changes.name !== undefined ||
			changes.listening_mode !== undefined ||
			changes.advanced_tools_enabled !== undefined ||
			changes.reasoning_effort !== undefined) &&
		sessionIsLocked(existing)
	)
		throw new SessionLockedError()
	if (
		changes.listening_mode &&
		changes.listening_mode !== "disabled" &&
		(changes.archived === true || (existing.archived_at && changes.archived !== false))
	)
		throw new Error("Unarchive this chat before enabling listening")

	return db.transaction(() => {
		const now = Date.now()
		if (changes.listening_mode && changes.listening_mode !== "disabled") {
			// A user's microphone has one selected conversation. Switch both
			// preferences in this transaction so clients never see two enabled chats.
			const others = db.prepare("SELECT id, meta FROM sessions WHERE id != ?").all(id) as {
				id: string
				meta: string | null
			}[]
			for (const other of others) {
				const metadata = parseSessionMetadata(other.meta)
				if (metadata.listening_mode !== "wake" && metadata.listening_mode !== "always-on") continue
				metadata.listening_mode = "disabled"
				stmts.updateSessionMeta.run(JSON.stringify(metadata), now, other.id)
			}
		}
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
		if (
			changes.listening_mode !== undefined ||
			changes.advanced_tools_enabled !== undefined ||
			changes.reasoning_effort !== undefined ||
			changes.archived === true
		) {
			const metadata = parseSessionMetadata(existing.meta)
			if (changes.listening_mode !== undefined) metadata.listening_mode = changes.listening_mode
			if (changes.advanced_tools_enabled !== undefined)
				metadata.advanced_tools_enabled = changes.advanced_tools_enabled
			if (changes.reasoning_effort !== undefined) metadata.reasoning_effort = changes.reasoning_effort
			if (changes.archived === true) metadata.listening_mode = "disabled"
			stmts.updateSessionMeta.run(JSON.stringify(metadata), now, id)
		}
		return getChatSession(id)
	})()
}

export function deleteChatSession(id: string): boolean {
	const existing = getChatSession(id)
	if (!existing) return false
	const goalJobs = stopConversationGoal(id)
	lockSession(id, getSessionsHandle(), false)
	stmts.deleteSession.run(id)
	cancelGoalJobs(goalJobs)
	return true
}

export function loadChatMessages(sessionId: string): StoredChatMessage[] {
	const receipts = new Map(
		(
			getSessionsHandle()
				.db.prepare(
					"SELECT message_id, request_id FROM chat_message_queue WHERE session_id = ? AND message_id IS NOT NULL",
				)
				.all(sessionId) as { message_id: number; request_id: string }[]
		).map((row) => [row.message_id, row.request_id]),
	)
	const rows = stmts.loadMessages.all(sessionId) as {
		id: number
		session_id: string
		role: string
		content: string
		created_at: number
	}[]
	return rows.map((message) => ({
		...message,
		...(receipts.has(message.id) ? { request_id: receipts.get(message.id) } : {}),
		content: parseStoredContent(message.content),
	}))
}

export function replaceChatMessages(sessionId: string, messages: { role: MessageRole; content: unknown }[]): boolean {
	if (!getChatSession(sessionId)) return false

	const now = Date.now()
	db.transaction(() => {
		resetContextHistory(sessionId)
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

export function deleteChatMessages(sessionId: string): boolean {
	if (!getChatSession(sessionId)) return false
	const goalJobs = stopConversationGoal(sessionId)

	const now = Date.now()
	db.transaction(() => {
		db.prepare("DELETE FROM chat_message_queue WHERE session_id = ?").run(sessionId)
		db.prepare("UPDATE sessions SET meta=json_remove(meta,'$.goal') WHERE id=?").run(sessionId)
		resetContextHistory(sessionId)
		stmts.deleteMessages.run(sessionId)
		stmts.bumpSession.run(now, sessionId)
	})()
	cancelGoalJobs(goalJobs)
	queueChatEmbeddingIndex()
	return true
}

function stopConversationGoal(sessionId: string): string[] {
	const ids = new GoalStore(getSessionsHandle().db).pending(sessionId).map((job) => job.id)
	const run = getActiveOrRecentChatRun(sessionId)
	if (run?.status === "running") abortChatRun(run)
	return ids
}

function cancelGoalJobs(ids: string[]): void {
	if (!ids.length) return
	void import("../tools/jobs/service")
		.then(({ getToolJobExecutor }) => Promise.all(ids.map((id) => getToolJobExecutor().cancel(id))))
		.catch((error: unknown) => console.error("Conversation goal cancellation failed:", error))
}

function resetContextHistory(sessionId: string): void {
	db.prepare(`DELETE FROM session_context_state WHERE session_id = ?`).run(sessionId)
	db.prepare(`DELETE FROM context_snapshots WHERE session_id = ?`).run(sessionId)
}

export function appendChatMessage(
	sessionId: string,
	role: MessageRole,
	content: unknown,
): { id: number; created_at: number } | null {
	if (!stmts.getSession.get(sessionId) || isSystemNotificationsSession(sessionId)) return null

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
