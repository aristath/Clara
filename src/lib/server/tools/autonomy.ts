import { conversationStateQuery } from "../chat/state-engine.ts"
import { chatStore } from "../chat/file-store"
import { getChatRun } from "../chat/run-state"
import { currentUserId, userDataDir } from "../core/users"
import type { BuiltinTool } from "./types"

/** Availability follows the actual session, never a model-selected profile or tool name. */
export function autonomyRestAvailable(sessionId?: string): boolean {
	if (!sessionId) return false
	const session = chatStore().session(sessionId)
	return conversationStateQuery("rest-tool", {
		command: "available",
		metadata: session?.meta,
		archivedAt: session?.archived_at,
		userId: currentUserId(),
	})
}

export const autonomyTools: BuiltinTool[] = [
	{
		name: "autonomy_rest",
		definition: {
			type: "function",
			function: {
				name: "autonomy_rest",
				description: "",
				parameters: {
					type: "object",
					properties: { minutes: { type: "number", default: 5, description: "" } },
					additionalProperties: false,
				},
			},
		},
		execute: (args, ctx) => {
			const run = ctx?.sessionId ? getChatRun(null, ctx.sessionId) : undefined
			const minutes = conversationStateQuery<number>("rest-tool", {
				command: "request",
				directory: chatStore().directory,
				userDirectory: userDataDir(currentUserId()),
				userId: currentUserId(),
				sessionId: ctx?.sessionId,
				runStatus: run?.status,
				runCreatedAt: run?.createdAt,
				invocationId: ctx?.invocationId,
				minutes: args.minutes,
			})
			return {
				ok: true,
				text: `Rest choice saved: ${minutes} minutes. The configured minimum interval also applies after this cycle and its tool work finish. The next wake time is not known yet. This choice applies once.`,
				data: { minutes, next_wake_at: null },
			}
		},
	},
]
