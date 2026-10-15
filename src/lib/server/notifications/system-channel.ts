import { randomUUID } from "node:crypto"
import { getNotificationStore, type NotificationStore } from "./store"
import { chatStore, type FileChatStore } from "../chat/file-store"
import { displayText } from "$lib/types/chat"
import { SYSTEM_NOTIFICATIONS_SESSION_ID } from "./constants"

export { SYSTEM_NOTIFICATIONS_SESSION_ID } from "./constants"

export interface RecentNotification {
	text: string
	createdAt: number
}

export function queueUserNotification(
	input: { message: string; silent?: boolean; now?: number },
	handle?: NotificationStore,
	files: FileChatStore = handle?.chats ?? chatStore(),
): { notificationId: number; messageId: number } {
	const target = handle ?? getNotificationStore()
	if (files !== target.chats) throw new Error("Notification history must use the queue owner's chat store")
	const now = input.now ?? Date.now()
	const messageId = files.nextMessageId()
	const notificationId = target.enqueue(
		{
			dedupeKey: `proactive:${randomUUID()}`,
			kind: "proactive",
			title: "Clara",
			body: input.message,
			destination: "CHAT",
			silent: input.silent,
			createdAt: now,
		},
		{ messageId, text: input.message, createdAt: now },
	)
	return { notificationId, messageId }
}

export function loadRecentNotifications(files: FileChatStore = chatStore()): RecentNotification[] {
	return files
		.messages(SYSTEM_NOTIFICATIONS_SESSION_ID)
		.filter((message) => message.role === "assistant")
		.slice(-5)
		.map((message) => ({ text: displayText(message.content), createdAt: message.created_at }))
}
