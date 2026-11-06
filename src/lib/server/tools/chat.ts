import { conversationTool, conversationToolWrite } from "../chat/tool-application.ts"
import { chatStore, type FileChatStore } from "../chat/file-store"
import { nextChatMessage } from "../chat/message-reader"
import { builtinToolDefinition } from "./native-registry.ts"
import type { ToolContext, ToolResult } from "./types"
import type { BuiltinTool } from "./types"

export const chatTools: BuiltinTool[] = [
	{
		name: "next_chat_message",
		get definition() {
			return builtinToolDefinition("next_chat_message")
		},
		execute: (args, ctx) => nextChatMessage(args, ctx),
	},
	{
		name: "create_chat",
		get definition() {
			return builtinToolDefinition("create_chat")
		},
		execute: (args, ctx) => conversationToolWrite("create_chat", args, ctx),
	},
	{
		name: "search_previous_chats",
		get definition() {
			return builtinToolDefinition("search_previous_chats")
		},
		// eslint-disable-next-line @typescript-eslint/require-await -- Preserve asynchronous callback errors.
		execute: async (args, ctx) => conversationTool("search_previous_chats", args, ctx),
	},
	{
		name: "read_chat_messages",
		get definition() {
			return builtinToolDefinition("read_chat_messages")
		},
		execute: (args, ctx) => readChatMessages(args, ctx),
	},
]

export function readChatMessages(
	args: Record<string, unknown>,
	ctx: ToolContext = {},
	files: FileChatStore = chatStore(),
): ToolResult {
	return conversationTool("read_chat_messages", args, ctx, files)
}
