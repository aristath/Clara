import { createHash, randomUUID } from "node:crypto"
import { chatStore, type FileChatStore } from "../chat/file-store"
import { displayText, textContent } from "$lib/types/chat"
import { SYSTEM_NOTIFICATIONS_SESSION_ID } from "./constants"

export { SYSTEM_NOTIFICATIONS_SESSION_ID } from "./constants"
export interface RecentNotification {
	text: string
	createdAt: number
}
export interface UserNotificationInput {
	dedupeKey?: string
	title?: string
	body: string
	createdAt?: number
}
/** Post directly into a regular web conversation; no phone queue, receipts or background delivery. */
export function postUserNotification(
	input: { message: string; dedupeKey?: string; now?: number },
	files: FileChatStore = chatStore(),
): { messageId: number } {
	const text = input.message.trim()
	if (!text) throw new Error("Notification message is required")
	const now = input.now ?? Date.now()
	if (!Number.isSafeInteger(now) || now < 0) throw new Error("Invalid notification time")
	if (!files.session(SYSTEM_NOTIFICATIONS_SESSION_ID))
		files.create({
			format: 1,
			id: SYSTEM_NOTIFICATIONS_SESSION_ID,
			name: "Notifications",
			name_source: "manual",
			created_at: now,
			updated_at: now,
			agent_id: null,
			archived_at: null,
			meta: {},
		})
	const key = createHash("sha256")
		.update(input.dedupeKey ?? randomUUID())
		.digest("hex")
	let messageId = 0
	files.update(SYSTEM_NOTIFICATIONS_SESSION_ID, (chat) => {
		const stored = chat.metadata.meta.notification_keys
		const keys =
			stored && typeof stored === "object" && !Array.isArray(stored)
				? ({ ...stored } as Record<string, unknown>)
				: {}
		const existing =
			typeof keys[key] === "number" ? chat.messages.find((message) => message.id === keys[key]) : null
		if (existing) {
			if (existing.role !== "assistant" || displayText(existing.content) !== text)
				throw new Error("Notification idempotency conflict")
			messageId = existing.id
			return
		}
		messageId = files.nextMessageId()
		chat.messages.push({
			id: messageId,
			session_id: SYSTEM_NOTIFICATIONS_SESSION_ID,
			role: "assistant",
			content: textContent(text),
			created_at: now,
			state: "final",
			kind: "raw",
			finalized_at: now,
		})
		keys[key] = messageId
		chat.metadata.meta.notification_keys = keys
		chat.metadata.updated_at = Math.max(chat.metadata.updated_at, now)
	})
	return { messageId }
}
export function loadRecentNotifications(files: FileChatStore = chatStore()): RecentNotification[] {
	return files
		.messages(SYSTEM_NOTIFICATIONS_SESSION_ID)
		.filter((message) => message.role === "assistant")
		.slice(-5)
		.map((message) => ({ text: displayText(message.content), createdAt: message.created_at }))
}
