import { conversationTool, conversationToolWrite } from "../chat/tool-application.ts"
import { chatStore } from "../chat/file-store"
import { builtinToolDefinition } from "./native-registry.ts"
import { MODEL_RESULT_BYTES } from "./result-context"
import type { BuiltinTool, ToolResult } from "./types"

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

export const chatFileTools: BuiltinTool[] = [
	{
		name: "chat_read_file",
		get definition() {
			return builtinToolDefinition("chat_read_file")
		},
		execute: (args, ctx) => readChatFile(args, chatStore(), ctx?.maxResultBytes),
	},
	{
		name: "chat_write_file",
		get definition() {
			return builtinToolDefinition("chat_write_file")
		},
		execute: (args, ctx) => conversationToolWrite("chat_write_file", args, ctx),
	},
	{
		name: "chat_list_files",
		get definition() {
			return builtinToolDefinition("chat_list_files")
		},
		execute: (args) => conversationTool("chat_list_files", args),
	},
	{
		name: "chat_search_files",
		get definition() {
			return builtinToolDefinition("chat_search_files")
		},
		execute: (args) => conversationTool("chat_search_files", args),
	},
]
