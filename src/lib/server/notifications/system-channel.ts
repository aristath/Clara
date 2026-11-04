import { emitActivity } from "../observability/activity"
import { publicReplyToken } from "../chat/read-state"
import { textContent } from "$lib/types/chat"
import { randomUUID } from "node:crypto"
import { chatStore, type FileChatStore } from "../chat/file-store"
import { conversationStateQuery } from "../chat/state-engine"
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
/** The conversation owner publishes the message and its deduplication key together. */
export function postUserNotification(
	input: { message: string; dedupeKey?: string; now?: number },
	files: FileChatStore = chatStore(),
): { messageId: number } {
	let changed = false
	let result: { messageId: number; posted: boolean } | undefined
	try {
		result = conversationStateQuery(
			"notification",
			{
				command: "post",
				directory: files.directory,
				observed: files.historyRevision(SYSTEM_NOTIFICATIONS_SESSION_ID),
				message: input.message,
				readToken: publicReplyToken({
					role: "assistant",
					state: "final",
					content: textContent(input.message.trim()),
				}),
				key: input.dedupeKey ?? randomUUID(),
				now: input.now ?? Date.now(),
			},
			() => {
				changed = true
			},
		)
		return { messageId: result!.messageId }
	} finally {
		if (changed) files.notifyNativeSessionChange(result?.posted ? SYSTEM_NOTIFICATIONS_SESSION_ID : undefined)
		if (result?.posted)
			emitActivity({
				type: "chat.read-state.updated",
				userId: files.userId,
				sessionId: SYSTEM_NOTIFICATIONS_SESSION_ID,
			})
	}
}
export function loadRecentNotifications(files: FileChatStore = chatStore()): RecentNotification[] {
	return conversationStateQuery("notification", { command: "recent", directory: files.directory })
}
