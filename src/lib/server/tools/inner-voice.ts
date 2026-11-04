import { persistConversationState } from "$lib/server/chat/state-engine"
import {
	startThought,
	thoughtState,
	returnThought,
	thoughtSessions,
	resumeThought,
	terminateThought,
	thoughtSourceContext,
} from "../inner-voice/store"
import { currentUserId } from "../core/users"
import { requiredStringArg, type BuiltinTool, type ToolContext } from "./types"

function privateSession(ctx?: ToolContext): string {
	if (currentUserId() !== "clara" || !ctx?.sessionId || !thoughtState(ctx.sessionId))
		throw new Error("Available only in a private thought-specific session.")
	return ctx.sessionId
}
export const innerVoiceTools: BuiltinTool[] = [
	{
		name: "inner_thought_sessions",
		definition: {
			type: "function",
			function: {
				name: "inner_thought_sessions",
				description:
					"During self-directed time, list my active or technically paused private thought sessions. Supply session_id to resume a paused session. This never copies a transcript or changes an archived session.",
				parameters: { type: "object", properties: { session_id: { type: "string" } } },
			},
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
		definition: {
			type: "function",
			function: {
				name: "inner_thought_start",
				description: "",
				parameters: {
					type: "object",
					properties: { content: { type: "string", description: "" } },
					required: ["content"],
				},
			},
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
		definition: {
			type: "function",
			function: {
				name: "inner_thought_return",
				description: "",
				parameters: {
					type: "object",
					properties: { content: { type: "string", description: "" } },
					required: ["content"],
				},
			},
		},
		execute: async (args, ctx) => {
			const text = requiredStringArg(args.content, "content")
			await persistConversationState(() => returnThought(privateSession(ctx), text))
			return { ok: true, text: "Reflection saved for the originating conversation; private session archived." }
		},
	},
	{
		name: "inner_thought_terminate",
		definition: {
			type: "function",
			function: {
				name: "inner_thought_terminate",
				description:
					"End and archive this private thought session without returning an answer. No reason, conclusion or arguments are required. Available only in its private thought-specific session.",
				parameters: { type: "object", properties: {}, additionalProperties: false },
			},
		},
		execute: async (_args, ctx) => {
			await persistConversationState(() => terminateThought(privateSession(ctx)))
			return { ok: true, text: "Private thought session archived." }
		},
	},
	{
		name: "inner_thought_source",
		definition: {
			type: "function",
			function: {
				name: "inner_thought_source",
				description:
					"Read the originating message and up to two neighboring messages from this thought's bound source conversation. No account or chat selection is accepted.",
				parameters: { type: "object", properties: {} },
			},
		},
		execute: (_args, ctx) => {
			return {
				ok: true,
				text: thoughtSourceContext(privateSession(ctx)),
			}
		},
	},
]
