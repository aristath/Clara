import { pendingReadTokens, publicReplyToken } from "./read-state"
import { resolveChatBrain, type ChatBrain } from "@clara/shared"
import { getToolJobStore } from "../tools/jobs/runtime-store"
import { clearQueueRecords, discardQueuedHistory, queuedRecords } from "./queue-store"
import { error } from "../http-kit"
import { hasRunningChatRun } from "./run-state"
import { chatStore } from "./file-store"
import {
	displayText,
	normalizeContent,
	parseStoredContent,
	messageHasContent,
	type MessageContent,
	type MessageRole,
} from "$lib/types/chat"
import { assignFallbackChatTitle, EMPTY_CHAT_TITLE, fallbackChatTitle, repairPendingChatTitles } from "./titles"
import { lockSession, publicSessionPrivacy, sessionIsLocked, SessionLockedError, parseSessionMetadata } from "./privacy"
import { isInternalSessionMetadata, isAutonomySessionMetadata } from "./internal-sessions"
import { chatVoiceSettings } from "./voice-settings"
import type { AssistantTextEdit, VoiceListeningMode } from "@clara/shared"
import { sessionAdvancedToolsEnabled } from "./advanced-tools"
import { abortChatRun, getActiveOrRecentChatRun } from "./run-state"
import { emitActivity } from "../observability/activity"
import { currentUserId } from "../core/users"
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

export function listChatSessions(archived: boolean): SessionRow[] {
	const store = chatStore()
	repairPendingChatTitles(store)
	return store
		.sessions()
		.filter((row) => !isInternalSessionMetadata(row.meta) && Boolean(row.archived_at) === archived)
		.sort((a, b) => b.updated_at - a.updated_at || a.id.localeCompare(b.id))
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
	const id = crypto.randomUUID(),
		now = Date.now()
	const explicitName = typeof name === "string" ? name.trim() : ""
	store.create({
		format: 2,
		id,
		name: explicitName || EMPTY_CHAT_TITLE,
		name_source: explicitName ? "manual" : "pending",
		created_at: now,
		updated_at: now,
		agent_id: null,
		archived_at: null,
		meta: {},
	})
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
	if (
		changes.listening_mode &&
		changes.listening_mode !== "disabled" &&
		(changes.archived === true || (existing.archived_at && changes.archived !== false))
	)
		throw new Error("Unarchive this chat before enabling listening")
	const now = Date.now()
	const changed: ReturnType<typeof store.list> = []
	const previous = store.read(id)!
	try {
		store.update(id, (chat) => {
			const meta = chat.metadata
			if (changes.name !== undefined) {
				const name = changes.name.trim()
				const firstUser = chat.messages.find((message) => message.role === "user" && message.kind !== "summary")
				meta.name = name || (firstUser ? fallbackChatTitle(displayText(firstUser.content)) : EMPTY_CHAT_TITLE)
				meta.name_source = name ? "manual" : firstUser ? "fallback" : "pending"
			}
			if (changes.agent_id !== undefined) meta.agent_id = changes.agent_id
			if (changes.archived !== undefined) meta.archived_at = changes.archived ? now : null
			if (changes.listening_mode !== undefined) meta.meta.listening_mode = changes.listening_mode
			if (changes.advanced_tools_enabled !== undefined)
				meta.meta.advanced_tools_enabled = changes.advanced_tools_enabled
			if (changes.reasoning_effort !== undefined) meta.meta.reasoning_effort = changes.reasoning_effort
			if (changes.chat_brain !== undefined) meta.meta.chat_brain = changes.chat_brain
			if (changes.archived === true) meta.meta.listening_mode = "disabled"
			meta.updated_at = now
		})
		changed.push(previous)
		if (changes.listening_mode && changes.listening_mode !== "disabled") {
			for (const other of store.list()) {
				if (
					other.metadata.id === id ||
					!["wake", "always-on"].includes(String(other.metadata.meta.listening_mode))
				)
					continue
				const original = structuredClone(other)
				other.metadata.meta.listening_mode = "disabled"
				other.metadata.updated_at = now
				store.write(other)
				changed.push(original)
			}
		}
	} catch (error) {
		for (const original of changed.reverse()) store.write(original)
		throw error
	}

	return getChatSession(id)
}
export function deleteChatSession(id: string): boolean {
	if (!getChatSession(id)) return false
	clearQueueRecords(id)
	const jobs = stopConversationRun(id)
	lockSession(id, chatStore(), false)
	const removed = chatStore().delete(id)
	cancelConversationJobs(jobs)
	return removed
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
	if (hasRunningChatRun(sessionId)) error(409, "Stop the active reply before editing this conversation")
	const store = chatStore(),
		now = Date.now()
	const previous = store.messages(sessionId)
	if (expectedLastMessageId !== undefined && (previous.at(-1)?.id ?? null) !== expectedLastMessageId)
		error(409, "Conversation changed; refresh it before editing")
	let matchingPrefix = true
	const replacement = messages.map((message, index) => {
		const original = previous[index]
		const content = normalizeContent(message.content)
		if (message.id !== undefined) {
			if (!matchingPrefix || original?.id !== message.id || original.role !== message.role)
				error(409, "Retained messages changed; refresh the conversation before editing")
			// The client retains this row. Preserve newer background results and all metadata.
			return original
		}
		if (
			matchingPrefix &&
			original?.role === message.role &&
			JSON.stringify(original.content) === JSON.stringify(content)
		)
			return original
		matchingPrefix = false
		return {
			id: store.nextMessageId(),
			session_id: sessionId,
			role: message.role,
			content,
			created_at: now,
			state: "final" as const,
			kind: "raw" as const,
			finalized_at: now,
		}
	})
	const queueCutoff = queuedRecords()
		.filter((row) => row.session_id === sessionId)
		.reduce((max, row) => Math.max(max, row.id), 0)
	store.update(sessionId, (chat) => {
		chat.messages = replacement
		// Commit invalidation with the transcript, including recovery after a crash before receipt cleanup.
		chat.metadata.meta.history_queue_cutoff = queueCutoff
		chat.metadata.updated_at = now
	})
	discardQueuedHistory(sessionId, queueCutoff)
	const firstUser = messages.find((message) => message.role === "user")
	if (firstUser) assignFallbackChatTitle(store, sessionId, firstUser.content)
	return true
}
export function deleteChatMessages(sessionId: string): boolean {
	if (!getChatSession(sessionId)) return false
	clearQueueRecords(sessionId)
	const jobs = stopConversationRun(sessionId)
	chatStore().update(sessionId, (chat) => {
		chat.messages = []
		delete chat.metadata.meta.chat_queue
		chat.metadata.updated_at = Date.now()
	})
	cancelConversationJobs(jobs)
	return true
}

/** Correct finalized assistant text in place; keep subsequent turns and jobs. */
export function editAssistantMessage(sessionId: string, messageId: number, edits: AssistantTextEdit[]): boolean {
	if (!requireUnlockedChatSession(sessionId)) return false
	if (hasRunningChatRun(sessionId)) error(409, "Stop the active reply before editing this conversation")
	const store = chatStore()
	const message = store.read(sessionId)?.messages.find((row) => row.id === messageId && row.kind !== "summary")
	if (!message) return false
	if (message.role !== "assistant") error(400, "Only Clara's responses can be corrected")
	if (message.state !== "final") error(409, "Wait for the response to finish before editing it")
	for (const edit of edits) {
		const part = message.content.parts[edit.partIndex]
		if (part?.type !== "text" || part.text !== edit.expectedText)
			error(409, "Response changed; reopen the editor before saving your correction")
	}
	store.updateMessage(sessionId, messageId, (row) => {
		for (const edit of edits) {
			const part = row.content.parts[edit.partIndex]
			if (part.type === "text") part.text = edit.text
		}
	})
	emitActivity({ type: "chat.message.updated", userId: currentUserId(), sessionId, messageId })
	return true
}
function stopConversationRun(sessionId: string): string[] {
	const run = getActiveOrRecentChatRun(sessionId)
	if (run?.status === "running") abortChatRun(run)
	return getToolJobStore()
		.sessionJobs(sessionId)
		.filter((job) => ["queued", "running", "pending"].includes(job.status))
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
	const message = chatStore().appendMessage(sessionId, role, content)
	if (!message) return null
	if (role === "user") assignFallbackChatTitle(chatStore(), sessionId, content)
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
	const value = chatStore().findMessage(messageId)?.message.reaction
	return value ? { type: value } : null
}
export function setMessageReaction(messageId: number, type: string): boolean {
	const found = chatStore().findMessage(messageId)
	if (!found) return false
	chatStore().updateMessage(found.chat.metadata.id, messageId, (message) => {
		message.reaction = type
		message.reaction_created_at = Date.now()
		message.reaction_processed = false
	})
	return true
}
export function deleteMessageReaction(messageId: number): void {
	const found = chatStore().findMessage(messageId)
	if (found)
		chatStore().updateMessage(found.chat.metadata.id, messageId, (message) => {
			delete message.reaction
		})
}
