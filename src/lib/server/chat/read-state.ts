import { conversationStateQuery } from "./state-engine.ts"
import { emitActivity } from "../observability/activity.ts"
import type { FileChatMessage } from "./markdown.ts"

/** Public output only: changes to thoughts and tool receipts do not create unread replies. */
export function publicReplyToken(message: Pick<FileChatMessage, "role" | "state" | "content">): string | null {
	return conversationStateQuery("chatRun", { command: "reply-token", message })
}

export function pendingReadTokens(directory: string, sessionId: string): Record<string, string> {
	return conversationStateQuery("read-state", { command: "pending", directory, sessionId })
}

/** Each version is acknowledged separately, so stale tabs cannot clear newer output or offscreen replies. */
export function acknowledgeReplies(
	directory: string,
	sessionId: string,
	receipts: { id: number; token: string }[],
	userId: string,
): { id: number; token: string }[] {
	const result = conversationStateQuery<{ read: { id: number; token: string }[]; changed: boolean }>("read-state", {
		command: "acknowledge",
		directory,
		sessionId,
		receipts,
	})
	if (result.changed) void emitActivity({ type: "chat.read-state.updated", userId, sessionId })
	return result.read
}
