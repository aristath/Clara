import { requestFollowUp } from "../chat/follow-ups"
import { builtinToolDefinition } from "./native-registry.ts"
import type { BuiltinTool } from "./types"

export const followUpTools: BuiltinTool[] = [
	{
		name: "chat_follow_up",
		get definition() {
			return builtinToolDefinition("chat_follow_up")
		},
		execute: (args, ctx) => {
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
