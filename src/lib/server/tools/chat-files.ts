import { conversationTool, conversationToolWrite } from "../chat/tool-application.ts"
import { chatStore } from "../chat/file-store"
import { MODEL_RESULT_BYTES } from "./result-context"
import type { ToolResult } from "./types"

export function readChatFile(
	args: Record<string, unknown>,
	files = chatStore(),
	budget = MODEL_RESULT_BYTES,
): ToolResult {
	return conversationTool("chat_read_file", args, { maxResultBytes: budget }, files)
}

export function writeChatFile(args: Record<string, unknown>, files = chatStore()): Promise<ToolResult> {
	return conversationToolWrite("chat_write_file", args, {}, files)
}
