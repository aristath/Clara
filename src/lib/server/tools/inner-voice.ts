import { persistConversationState } from "$lib/server/chat/state-engine"
import { currentUserId } from "../core/users"
import {
	resumeThought,
	returnThought,
	startThought,
	terminateThought,
	thoughtSessions,
	thoughtSourceContext,
	thoughtState,
} from "../inner-voice/store"
import { builtinToolDefinition } from "./native-registry.ts"
import { requiredStringArg, type BuiltinTool, type ToolContext } from "./types"

function privateSession(ctx?: ToolContext): string {
	if (currentUserId() !== "clara" || !ctx?.sessionId || !thoughtState(ctx.sessionId))
		throw new Error("Available only in a private thought-specific session.")
	return ctx.sessionId
}
export const innerVoiceTools: BuiltinTool[] = [
	{
		name: "inner_thought_sessions",
		get definition() {
			return builtinToolDefinition("inner_thought_sessions")
		},
		execute: async (args, ctx) => {
			if (currentUserId() !== "clara" || ctx?.profile !== "inner_autonomy")
				throw new Error("Available only during self-directed time.")
			const id = args.session_id === undefined ? undefined : requiredStringArg(args.session_id, "session_id")
			if (id !== undefined) await resumeThought(id)
			const sessions = await persistConversationState(() => thoughtSessions())
			return { ok: true, text: JSON.stringify(sessions) }
		},
	},
	{
		name: "inner_thought_start",
		get definition() {
			return builtinToolDefinition("inner_thought_start")
		},
		execute: async (args, ctx) => {
			ctx?.signal?.throwIfAborted()
			if (ctx?.profile && ctx.profile !== "chat")
				throw new Error("Private thoughts start only from a foreground conversation.")
			const content = requiredStringArg(args.content, "content")
			const sessionId = await persistConversationState((recovering) =>
				startThought(content, ctx ?? {}, recovering),
			)
			return {
				ok: true,
				text: "Thought saved for private reflection.",
				data: { status: "pending", session_id: sessionId },
			}
		},
	},
	{
		name: "inner_thought_return",
		get definition() {
			return builtinToolDefinition("inner_thought_return")
		},
		execute: async (args, ctx) => {
			const text = requiredStringArg(args.content, "content")
			await persistConversationState(() => returnThought(privateSession(ctx), text))
			return { ok: true, text: "Reflection saved for the originating conversation; private session archived." }
		},
	},
	{
		name: "inner_thought_terminate",
		get definition() {
			return builtinToolDefinition("inner_thought_terminate")
		},
		execute: async (_args, ctx) => {
			await persistConversationState(() => terminateThought(privateSession(ctx)))
			return { ok: true, text: "Private thought session archived." }
		},
	},
	{
		name: "inner_thought_source",
		get definition() {
			return builtinToolDefinition("inner_thought_source")
		},
		execute: (_args, ctx) => {
			return {
				ok: true,
				text: thoughtSourceContext(privateSession(ctx)),
			}
		},
	},
]
