import { deliverProactiveMessage } from "../integrations/telegram-session"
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
		execute: async ({ message, silent }) => {
			const text = requiredStringArg(message, "message").trim()
			const result = await deliverProactiveMessage(text, {
				silent: optionalBooleanArg(silent, "silent") === true,
			})
			return {
				ok: result.ok,
				text: result.ok
					? llmString("tool_results.notification.sent", { chunks: result.chunks })
					: (result.message ?? llmString("tool_results.notification.not_sent")),
				data: { skipped: result.skipped === true, chunks: result.chunks },
			}
		},
	},
]
