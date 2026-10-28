import { startThought, thoughtState, updateThought, returnThought, sourcePrompt } from "../inner-voice/store"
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
			const { chatStore } = await import("../chat/file-store")
			if (args.session_id !== undefined) {
				const id = requiredStringArg(args.session_id, "session_id")
				const state = thoughtState(id)
				if (state?.status !== "paused") throw new Error("Only a technically paused thought can be resumed.")
				if (sourcePrompt(state.source) === null) {
					updateThought(id, { status: "source_missing" })
					throw new Error("Source no longer available; thought archived.")
				}
				updateThought(id, { status: "active", repetitions: 0, failures: 0, pauseReason: undefined })
			}
			const sessions = chatStore()
				.sessions()
				.filter((s) => s.archived_at === null)
				.flatMap((s) => {
					const state = thoughtState(s.id)
					return state ? [{ id: s.id, status: state.status, reason: state.pauseReason }] : []
				})
			return { ok: true, text: JSON.stringify(sessions) }
		},
	},
	{
		name: "inner_thought_start",
		definition: {
			type: "function",
			function: {
				name: "inner_thought_start",
				description:
					"Put a self-contained thought aside for private reflection. Prefer <inner-thought>thought</inner-thought> in response text. The runtime records the source automatically.",
				parameters: { type: "object", properties: { content: { type: "string" } }, required: ["content"] },
			},
		},
		execute: (args, ctx) => {
			ctx?.signal?.throwIfAborted()
			if (ctx?.profile && ctx.profile !== "chat")
				throw new Error("Private thoughts start only from a foreground conversation.")
			const sessionId = startThought(requiredStringArg(args.content, "content"), ctx ?? {})
			return { ok: true, text: "Private thought started.", data: { status: "pending", session_id: sessionId } }
		},
	},
	{
		name: "inner_thought_return",
		definition: {
			type: "function",
			function: {
				name: "inner_thought_return",
				description:
					"Use <bring-forward>selected reflection</bring-forward> to return to the exact originating chat and archive this private session.",
				parameters: { type: "object", properties: { content: { type: "string" } }, required: ["content"] },
			},
		},
		execute: (args, ctx) => {
			returnThought(privateSession(ctx), requiredStringArg(args.content, "content"))
			return { ok: true, text: "Thought handed back; private session archived." }
		},
	},
	{
		name: "inner_thought_terminate",
		definition: {
			type: "function",
			function: {
				name: "inner_thought_terminate",
				description:
					"Use <terminate-session/> to archive this private thought without returning an answer. No reason or conclusion is required.",
				parameters: { type: "object", properties: {} },
			},
		},
		execute: (_args, ctx) => {
			const id = privateSession(ctx)
			const state = thoughtState(id)!
			if (state.status === "active") updateThought(id, { status: "terminated" })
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
		execute: async (_args, ctx) => {
			const state = thoughtState(privateSession(ctx))!
			if (sourcePrompt(state.source) === null) throw new Error("Source context is no longer available.")
			const { chatStore } = await import("../chat/file-store")
			const { searchableMessageText } = await import("../chat/search")
			const rows = chatStore(state.source.userId).messages(state.source.sessionId, { includeStreaming: true })
			const index = rows.findIndex((m) => m.id === state.source.messageId)
			if (index < 0) throw new Error("Source context is no longer available.")
			return {
				ok: true,
				text: rows
					.slice(Math.max(0, index - 2), index + 1)
					.map((m) => `${m.role}: ${searchableMessageText(m.content, false, m.role)}`)
					.join("\n\n"),
			}
		},
	},
]
