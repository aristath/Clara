import { db, stmts } from "../core/user-db"
import { currentUserId } from "../core/users"
import { queueChatEmbeddingIndex } from "../chat/search"
import { parseStoredContent, serializeContent, textContent, type ChatMessage } from "$lib/types/chat"
import { stripToolTraceBlocks } from "@clara/shared"
import {
	loadTelegramConfig,
	sendTelegramMessage,
	telegramConfigured,
	type TelegramConfig,
	type TelegramSendResult,
} from "./telegram"
import { enqueueMobileNotification } from "$lib/server/notifications/store"

/**
 * The Telegram bridge is backed by a single persistent chat session per user (named after
 * `config.sessionName`, default "Remote"). That conversation is the source of truth: inbound
 * Telegram messages, assistant replies, and proactive notifications all live in it, and any
 * assistant turn finalized there is mirrored back out to Telegram.
 */

export function getOrCreateRemoteSession(config: TelegramConfig): string {
	const existing = stmts.getActiveSessionByName.get(config.sessionName) as { id: string } | undefined
	if (existing?.id) return existing.id

	const id = crypto.randomUUID()
	const now = Date.now()
	stmts.insertSession.run(id, config.sessionName, now, now, null)
	return id
}

/** Returns the current user's Remote session id without creating one. */
export function getRemoteSessionId(config: TelegramConfig): string | null {
	const existing = stmts.getActiveSessionByName.get(config.sessionName) as { id: string } | undefined
	return existing?.id ?? null
}

export function hasTelegramRouteForCurrentUser(config: TelegramConfig): boolean {
	const userId = currentUserId()
	return Object.values(config.users).some((route) => route.userId === userId)
}

export function appendUserMessage(sessionId: string, text: string): void {
	appendMessage(sessionId, "user", text)
}

export function appendAssistantMessage(sessionId: string, text: string): void {
	appendMessage(sessionId, "assistant", text)
}

function appendMessage(sessionId: string, role: "user" | "assistant", text: string): void {
	const now = Date.now()
	db.transaction(() => {
		stmts.insertMessage.run(sessionId, role, serializeContent(textContent(text)), now)
		stmts.bumpSession.run(now, sessionId)
	})()
	queueChatEmbeddingIndex()
}

export function loadChatMessages(sessionId: string): ChatMessage[] {
	const rows = stmts.loadMessages.all(sessionId) as { id: number; role: "user" | "assistant"; content: string }[]
	return rows
		.filter((row) => row.role === "user" || row.role === "assistant")
		.map((row) => ({ id: row.id, role: row.role, content: parseStoredContent(row.content) }))
}

/** Strip think blocks and tool-trace noise so only the user-facing prose reaches Telegram. */
export function visibleTelegramReply(text: string): string {
	return stripToolTraceBlocks(text.replace(/<think>[\s\S]*?<\/think>/g, "").replace(/<think>[\s\S]*/g, "")).trim()
}

/**
 * Deliver a proactive (notify_user / tool-initiated) message. Records it into the Remote
 * conversation as an assistant turn so the thread stays the single source of truth, then sends
 * it to Telegram. Proactive messages have no ChatRun, so they cannot ride the completion mirror.
 */
export async function deliverProactiveMessage(
	text: string,
	opts: { silent?: boolean } = {},
): Promise<TelegramSendResult> {
	const mobileNotificationId = enqueueMobileNotification({
		dedupeKey: `proactive:${crypto.randomUUID()}`,
		kind: "proactive",
		title: "Clara",
		body: text,
		destination: "CHAT",
		silent: opts.silent,
	})
	const config = await loadTelegramConfig()
	if (telegramConfigured(config) && hasTelegramRouteForCurrentUser(config)) {
		const sessionId = getOrCreateRemoteSession(config)
		appendAssistantMessage(sessionId, text)
	}
	const telegram = await sendTelegramMessage(text, { config, silent: opts.silent })
	return {
		...telegram,
		ok: true,
		skipped: false,
		message: telegram.ok ? telegram.message : `Queued for paired devices (${mobileNotificationId}).`,
	}
}
