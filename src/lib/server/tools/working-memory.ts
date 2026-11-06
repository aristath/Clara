import { conversationTool, conversationToolWrite } from "../chat/tool-application.ts"
import { builtinToolDefinition } from "./native-registry.ts"
import type { BuiltinTool } from "./types"

export const workingMemoryTools: BuiltinTool[] = [
	{
		name: "conversation_memory_read",
		get definition() {
			return builtinToolDefinition("conversation_memory_read")
		},
		// eslint-disable-next-line @typescript-eslint/require-await -- Preserve asynchronous errors and host cancellation.
		execute: async (args, ctx) => {
			ctx?.signal?.throwIfAborted()
			return conversationTool("conversation_memory_read", args, ctx)
		},
	},
	{
		name: "conversation_memory_write",
		get definition() {
			return builtinToolDefinition("conversation_memory_write")
		},
		execute: (args, ctx) => conversationToolWrite("conversation_memory_write", args, ctx),
	},
]
