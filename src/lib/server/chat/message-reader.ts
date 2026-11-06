import { conversationStateQuery } from "./state-engine.ts"
import { chatStore } from "./file-store"
import type { ToolContext, ToolResult } from "../tools/types"

/** Bookmark selection, privacy and publication belong to the conversation owner. */
export function nextChatMessage(args: Record<string, unknown>, ctx: ToolContext = {}, files = chatStore()): ToolResult {
	return conversationStateQuery("tool-messages", {
		command: "next_chat_message",
		directory: files.directory,
		userId: files.userId,
		args,
		context: { sessionId: ctx.sessionId, maxResultBytes: ctx.maxResultBytes, invocationId: ctx.invocationId },
	})
}

export function readerSource(
	sessionId: string,
	files = chatStore(),
): { session_id: string; message_id: number } | undefined {
	return (
		conversationStateQuery<{ session_id: string; message_id: number } | null>("tool-messages", {
			command: "reader-source",
			directory: files.directory,
			userId: files.userId,
			context: { sessionId },
		}) ?? undefined
	)
}
