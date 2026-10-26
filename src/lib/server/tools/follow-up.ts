import { requestFollowUp } from "../chat/follow-ups"
import type { BuiltinTool } from "./types"

export const followUpTools: BuiltinTool[] = [
	{
		name: "chat_follow_up",
		definition: {
			type: "function",
			function: {
				name: "chat_follow_up",
				description: "",
				parameters: {
					type: "object",
					properties: { seconds: { type: "number", default: 30, description: "" } },
					additionalProperties: false,
				},
			},
		},
		execute: (args, ctx) => {
			if (!ctx?.inlineAction)
				throw new Error('Write <follow-up seconds="30"/> directly in response text to schedule a follow-up.')
			if (!ctx?.sessionId || !ctx.messageId || !ctx.invocationId)
				throw new Error("Follow-up requires its source response and runtime invocation identity")
			const seconds = requestFollowUp(ctx.sessionId, ctx.messageId, ctx.invocationId, args.seconds)
			return {
				ok: true,
				text: `Follow-up scheduled: ${seconds}s after this turn finishes.`,
				data: { seconds, due_at: null },
			}
		},
	},
]
