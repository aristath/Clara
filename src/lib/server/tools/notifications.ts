import { postUserNotification } from "../notifications/system-channel"
import { llmString } from "../llm/strings"
import { requiredStringArg, type BuiltinTool } from "./types"

export const notificationTools: BuiltinTool[] = [
	{
		name: "notify_user",
		definition: {
			type: "function",
			function: {
				name: "notify_user",
				description: "",
				parameters: {
					type: "object",
					properties: {
						message: { type: "string", description: "" },
					},
					required: ["message"],
				},
			},
		},
		execute: ({ message }) => {
			const text = requiredStringArg(message, "message").trim()
			const result = postUserNotification({
				message: text,
			})
			return {
				ok: true,
				text: llmString("tool_results.notification.sent"),
				data: { messageId: result.messageId },
			}
		},
	},
]
