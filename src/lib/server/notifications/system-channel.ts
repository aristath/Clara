import { getUserStateHandle } from "../core/user-db"
import { chatStore, type FileChatStore } from "../chat/file-store"
import { displayText, textContent } from "$lib/types/chat"
import { enqueueMobileNotification } from "./store"
import { SYSTEM_NOTIFICATIONS_SESSION_ID } from "./constants"

type SessionsHandle = ReturnType<typeof getUserStateHandle>

export { SYSTEM_NOTIFICATIONS_SESSION_ID } from "./constants"

export interface RecentNotification {
	text: string
	createdAt: number
}

export function queueUserNotification(
	input: { message: string; silent?: boolean; now?: number },
	handle?: SessionsHandle,
	files: FileChatStore = chatStore(),
): { notificationId: number; messageId: number } {
	const target = handle ?? getUserStateHandle()
	const now = input.now ?? Date.now()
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
	if (!files.session(SYSTEM_NOTIFICATIONS_SESSION_ID))
		files.create({
			format: 1,
			id: SYSTEM_NOTIFICATIONS_SESSION_ID,
			name: SYSTEM_NOTIFICATIONS_SESSION_ID,
			name_source: "manual",
			created_at: now,
			updated_at: now,
			agent_id: null,
			archived_at: null,
			meta: {},
		})
	const message = files.appendMessage(SYSTEM_NOTIFICATIONS_SESSION_ID, "assistant", textContent(input.message), {
		now,
	})!
	return { notificationId, messageId: message.id }
}

export function loadRecentNotifications(files: FileChatStore = chatStore()): RecentNotification[] {
	return files
		.messages(SYSTEM_NOTIFICATIONS_SESSION_ID)
		.filter((message) => message.role === "assistant")
		.slice(-5)
		.map((message) => ({ text: displayText(message.content), createdAt: message.created_at }))
}
