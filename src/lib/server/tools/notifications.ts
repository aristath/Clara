import { queueUserNotification } from "../notifications/system-channel"
import { llmString } from "../llm/strings"
import { optionalBooleanArg, requiredStringArg, type BuiltinTool } from "./types"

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
						silent: { type: "boolean", description: "" },
					},
					required: ["message"],
				},
			},
		},
		execute: ({ message, silent }) => {
			const text = requiredStringArg(message, "message").trim()
			const result = queueUserNotification({
				message: text,
				silent: optionalBooleanArg(silent, "silent") === true,
			})
			return {
				ok: true,
				text: llmString("tool_results.notification.sent"),
				data: { notificationId: result.notificationId },
			}
		},
	},
]
