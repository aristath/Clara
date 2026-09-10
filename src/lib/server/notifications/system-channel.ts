import { getSessionsHandle } from "../core/user-db"
import { queueChatEmbeddingIndex } from "../chat/search"
import { displayText, parseStoredContent, serializeContent, textContent } from "$lib/types/chat"
import { enqueueMobileNotification } from "./store"
import { SYSTEM_NOTIFICATIONS_SESSION_ID } from "./constants"

type SessionsHandle = ReturnType<typeof getSessionsHandle>

export { SYSTEM_NOTIFICATIONS_SESSION_ID } from "./constants"

export interface RecentNotification {
	text: string
	createdAt: number
}

export function queueUserNotification(
	input: { message: string; silent?: boolean; now?: number },
	handle?: SessionsHandle,
): { notificationId: number; messageId: number } {
	const target = handle ?? getSessionsHandle()
	const now = input.now ?? Date.now()
	const result = target.db.transaction(() => {
		target.db
			.prepare(
				`INSERT OR IGNORE INTO sessions (id, name, created_at, updated_at, agent_id)
				 VALUES (?, ?, ?, ?, NULL)`,
			)
			.run(SYSTEM_NOTIFICATIONS_SESSION_ID, SYSTEM_NOTIFICATIONS_SESSION_ID, now, now)
		const notificationId = enqueueMobileNotification(
			{
				dedupeKey: `proactive:${crypto.randomUUID()}`,
				kind: "proactive",
				title: "Clara",
				body: input.message,
				destination: "CHAT",
				silent: input.silent,
				createdAt: now,
			},
			target,
		)
		const inserted = target.stmts.insertMessage.run(
			SYSTEM_NOTIFICATIONS_SESSION_ID,
			"assistant",
			serializeContent(textContent(input.message)),
			now,
		)
		target.stmts.bumpSession.run(now, SYSTEM_NOTIFICATIONS_SESSION_ID)
		return { notificationId, messageId: Number(inserted.lastInsertRowid) }
	})()
	if (!handle) queueChatEmbeddingIndex()
	return result
}

export function loadRecentNotifications(handle: SessionsHandle = getSessionsHandle()): RecentNotification[] {
	const rows = handle.db
		.prepare(
			`SELECT content, created_at
			 FROM messages
			 WHERE session_id = ? AND role = 'assistant' AND kind = 'raw' AND state = 'final'
			 ORDER BY id DESC
			 LIMIT 5`,
		)
		.all(SYSTEM_NOTIFICATIONS_SESSION_ID) as { content: string; created_at: number }[]
	return rows.reverse().map((row) => ({
		text: displayText(parseStoredContent(row.content)),
		createdAt: row.created_at,
	}))
}
