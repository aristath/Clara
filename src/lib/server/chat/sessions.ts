import { pendingReadTokens, publicReplyToken } from "./read-state"
import { resolveChatBrain, type ChatBrain } from "@clara/shared"
import { getToolJobStore } from "../tools/jobs/runtime-store"
import { hasRunningChatRun } from "./run-state"
import { chatStore } from "./file-store"
import {
	displayText,
	parseStoredContent,
	messageHasContent,
	type MessageContent,
	type MessageRole,
} from "$lib/types/chat"
import { repairPendingChatTitles } from "./titles"
import { lockSession, publicSessionPrivacy, sessionIsLocked, SessionLockedError, parseSessionMetadata } from "./privacy"
import { isInternalSessionMetadata, isAutonomySessionMetadata } from "./internal-sessions"
import { chatVoiceSettings } from "./voice-settings"
import type { VoiceListeningMode } from "@clara/shared"
import { sessionAdvancedToolsEnabled } from "./advanced-tools"
import { abortChatRun, getActiveOrRecentChatRun } from "./run-state"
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
	const store = chatStore()
	repairPendingChatTitles(store)
	return store
		.sessions()
		.filter(
			(row) =>
				!isInternalSessionMetadata(row.meta) &&
				Boolean(row.archived_at) === archived &&
				(!listeningOnly || chatVoiceSettings(row).listening_mode !== "disabled"),
		)
		.sort((a, b) => b.updated_at - a.updated_at || a.id.localeCompare(b.id))
		.slice(0, limit)
		.map(publicChatSession)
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
		advanced_tools_enabled: !session.history_error && sessionAdvancedToolsEnabled(session.id),
		reasoning_effort: typeof effort === "string" ? effort : null,
		chat_brain: resolveChatBrain(parseSessionMetadata(session.meta).chat_brain),
		private: privacy.private,
		locked: privacy.locked,
		unread: !privacy.locked && !session.history_error && hasUnreadReplies(session.id),
		...(session.history_error ? { history_error: session.history_error } : {}),
	}
}

function hasUnreadReplies(id: string): boolean {
	try {
		return Object.keys(pendingReadTokens(chatStore().directory, id)).length > 0
	} catch {
		console.warn("Chat read state unavailable")
		return false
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
	const store = chatStore()
	const id = crypto.randomUUID()
	mutateConversation(store, "create", { sessionId: id, name })
	return store.session(id)!
}
export function getChatSession(id: string): SessionRow | null {
	const session = chatStore().session(id)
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
		chat_brain?: ChatBrain
	},
): SessionRow | null {
	const store = chatStore(),
		existing = getChatSession(id)
	if (!existing) return null
	if (
		(changes.name !== undefined ||
			changes.listening_mode !== undefined ||
			changes.advanced_tools_enabled !== undefined ||
			changes.reasoning_effort !== undefined ||
			changes.chat_brain !== undefined) &&
		sessionIsLocked(existing)
	)
		throw new SessionLockedError()
	if (!mutateConversation(store, "session-update", { sessionId: id, changes })) return null

	return getChatSession(id)
}
export async function deleteChatSession(id: string): Promise<boolean> {
	if (!getChatSession(id)) return false
	for (;;) {
		const jobs = stopConversationRun(id, true)
		if (!jobs.length) break
		const { getToolJobExecutor } = await import("../tools/jobs/service")
		const executor = getToolJobExecutor()
		await Promise.all(
			jobs.map(async (jobId) => {
				const job = await executor.cancel(jobId)
				if (["queued", "running", "pending"].includes(job.status)) await executor.wait(jobId)
			}),
		)
	}
	if (!chatStore().delete(id)) return false
	lockSession(id, chatStore(), false)
	return true
}
export function loadChatMessages(sessionId: string): StoredChatMessage[] {
	let pending: Record<string, string> = {}
	try {
		pending = pendingReadTokens(chatStore().directory, sessionId)
	} catch {
		console.warn("Chat read state unavailable")
	}
	return chatStore()
		.messages(sessionId, { includeStreaming: true })
		.filter((message) => messageHasContent(message.content))
		.map(({ compact: _compact, actions: _actions, ...message }) => message)
		.map((message) =>
			pending[message.id] && pending[message.id] === publicReplyToken(message)
				? { ...message, read_token: pending[message.id] }
				: message,
		)
}
export function replaceChatMessages(
	sessionId: string,
	messages: { id?: number; role: MessageRole; content: unknown }[],
	expectedLastMessageId?: number | null,
): boolean {
	if (!getChatSession(sessionId)) return false
	return mutateConversation(chatStore(), "replace", {
		sessionId,
		messages,
		expectedLastMessageId,
		running: hasRunningChatRun(sessionId),
		foreground: true,
	})
}
export function deleteChatMessages(sessionId: string): boolean {
	if (!getChatSession(sessionId)) return false
	if (!mutateConversation(chatStore(), "clear", { sessionId, foreground: true })) return false
	cancelConversationJobs(stopConversationRun(sessionId))
	return true
}

function stopConversationRun(sessionId: string, includeRunJobs = false): string[] {
	const run = getActiveOrRecentChatRun(sessionId)
	if (run?.status === "running") abortChatRun(run)
	return getToolJobStore()
		.sessionJobs(sessionId)
		.filter(
			(job) =>
				["queued", "running", "pending"].includes(job.status) &&
				(includeRunJobs || run?.status !== "running" || job.owner.runId !== run.id),
		)
		.map((job) => job.id)
}
function cancelConversationJobs(ids: string[]): void {
	if (!ids.length) return
	void import("../tools/jobs/service")
		.then(({ getToolJobExecutor }) => Promise.all(ids.map((id) => getToolJobExecutor().cancel(id))))
		.catch((error: unknown) => console.error("Conversation job cancellation failed:", error))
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
	return Object.fromEntries(
		chatStore()
			.messages(sessionId, { includeStreaming: true })
			.filter((message) => message.reaction)
			.map((message) => [message.id, message.reaction!]),
	)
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
