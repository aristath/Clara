import { autonomySchedules } from "../autonomy/schedule"
import { currentAutonomySessionId } from "../autonomy/sessions"
import { parseAutonomySessionMetadata } from "../chat/internal-sessions"
import { chatStore } from "../chat/file-store"
import { getChatRun } from "../chat/run-state"
import { currentUserId } from "../core/users"
import type { BuiltinTool } from "./types"

/** Availability follows the actual session, never a model-selected profile or tool name. */
export function autonomyRestAvailable(sessionId?: string): boolean {
	if (!sessionId) return false
	const session = chatStore().session(sessionId)
	const meta = parseAutonomySessionMetadata(session?.meta)?.system
	return !!meta && meta.ownerUserId === currentUserId() && session?.archived_at === null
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
			const session = ctx?.sessionId ? chatStore().session(ctx.sessionId) : null
			const meta = parseAutonomySessionMetadata(session?.meta)?.system
			if (
				meta?.ownerUserId !== currentUserId() ||
				ctx?.sessionId !== currentAutonomySessionId(meta.autonomyKind, currentUserId(), undefined, meta.topic)
			)
				throw new Error(
					"Rest changes only the current autonomous session. Foreground chats and worker sessions cannot change its cadence.",
				)
			const run = getChatRun(null, ctx.sessionId)
			if (run?.status !== "running" || !ctx.invocationId)
				throw new Error("Rest requires an active autonomous cycle and its runtime invocation identity")
			const scope = { kind: meta.autonomyKind, userId: currentUserId(), topic: meta.topic }
			const cycle = autonomySchedules.read(scope)?.cycle
			if (!cycle || run.createdAt < cycle.startedAt) throw new Error("No current scheduled autonomy cycle")
			const minutes = autonomySchedules.request(scope, cycle.runId, ctx.invocationId, args.minutes)
			return {
				ok: true,
				text: `Rest choice saved: ${minutes} minutes. The configured minimum interval also applies after this cycle and its tool work finish. The next wake time is not known yet. This choice applies once.`,
				data: { minutes, next_wake_at: null },
			}
		},
	},
]
