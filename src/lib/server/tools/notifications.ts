import { sendTelegramMessage } from "../integrations/telegram"
import { optionalBooleanArg, requiredStringArg, type BuiltinTool } from "./types"

export const notificationTools: BuiltinTool[] = [
	{
		name: "notify_user",
		definition: {
			type: "function",
			function: {
				name: "notify_user",
				description: "Send the user a short Telegram message. Use this for important completion notices, blockers, or updates that should reach the user away from the browser.",
				parameters: {
					type: "object",
					properties: {
						message: { type: "string", description: "The notification text to send." },
						silent: { type: "boolean", description: "If true, send without a phone notification sound." },
					},
					required: ["message"],
				},
			},
		},
		execute: async ({ message, silent }) => {
			const text = requiredStringArg(message, "message").trim()
			const result = await sendTelegramMessage(text, { silent: optionalBooleanArg(silent, "silent") === true })
			return {
				ok: result.ok,
				text: result.ok
					? `Sent Telegram notification in ${result.chunks} message${result.chunks === 1 ? "" : "s"}.`
					: result.message ?? "Telegram notification was not sent.",
				data: { skipped: result.skipped === true, chunks: result.chunks },
			}
		},
	},
]
