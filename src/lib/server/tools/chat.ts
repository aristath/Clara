import { conversationTool } from "../chat/tool-application.ts"
import { chatStore, type FileChatStore } from "../chat/file-store"
import type { ToolContext, ToolResult } from "./types"

export function readChatMessages(
	args: Record<string, unknown>,
	ctx: ToolContext = {},
	files: FileChatStore = chatStore(),
): ToolResult {
	return conversationTool("read_chat_messages", args, ctx, files)
}
