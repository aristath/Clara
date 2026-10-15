import { chatStore, type FileChatStore } from "../chat/file-store"
import { textContent, displayText } from "$lib/types/chat"
import { SYSTEM_NOTIFICATIONS_SESSION_ID } from "./constants"
import type { NotificationHistory } from "./records"

/** A reserved message ID makes replay idempotent, including a crash after the chat save. */
export function saveNotificationHistory(history: NotificationHistory, files: FileChatStore = chatStore()): void {
	if (!files.session(SYSTEM_NOTIFICATIONS_SESSION_ID))
		files.create({
			format: 1,
			id: SYSTEM_NOTIFICATIONS_SESSION_ID,
			name: SYSTEM_NOTIFICATIONS_SESSION_ID,
			name_source: "manual",
			created_at: history.createdAt,
			updated_at: history.createdAt,
			agent_id: null,
			archived_at: null,
			meta: {},
		})
	files.update(SYSTEM_NOTIFICATIONS_SESSION_ID, (chat) => {
		const existing = chat.messages.find((message) => message.id === history.messageId)
		if (existing) {
			if (
				existing.role !== "assistant" ||
				displayText(existing.content) !== history.text ||
				existing.created_at !== history.createdAt
			)
				throw new Error("Notification history message ID conflict")
			return
		}
		chat.messages.push({
			id: history.messageId,
			session_id: SYSTEM_NOTIFICATIONS_SESSION_ID,
			role: "assistant",
			content: textContent(history.text),
			created_at: history.createdAt,
			state: "final",
			kind: "raw",
			finalized_at: history.createdAt,
		})
		chat.metadata.updated_at = Math.max(chat.metadata.updated_at, history.createdAt)
	})
}
