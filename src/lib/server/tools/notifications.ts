import { randomUUID } from "node:crypto"
import { persistConversationState } from "../chat/state-engine"
import { llmString } from "../llm/strings"
import { postUserNotification } from "../notifications/system-channel"
import { builtinToolDefinition } from "./native-registry.ts"
import { requiredStringArg, type BuiltinTool } from "./types"

export const notificationTools: BuiltinTool[] = [
	{
		name: "notify_user",
		get definition() {
			return builtinToolDefinition("notify_user")
		},
		execute: async ({ message }, ctx) => {
			const text = requiredStringArg(message, "message").trim()
			const input = { message: text, dedupeKey: ctx?.invocationId ?? randomUUID(), now: Date.now() }
			const result = await persistConversationState(() => postUserNotification(input), ctx?.signal)
			return {
				ok: true,
				text: llmString("tool_results.notification.sent"),
				data: { messageId: result.messageId },
			}
		},
	},
]
