import { callSubconcious } from "../integrations/subconcious"
import { startThought } from "../inner-voice/store"
import { requiredStringArg, type BuiltinTool } from "./types"

export const subconciousTools: BuiltinTool[] = [
	{
		name: "call_subconcious",
		definition: {
			type: "function",
			function: {
				name: "call_subconcious",
				description: "",
				parameters: {
					type: "object",
					properties: { prompt: { type: "string", minLength: 1, description: "" } },
					required: ["prompt"],
					additionalProperties: false,
				},
			},
		},
		execute: (args, ctx) => {
			ctx?.signal?.throwIfAborted()
			if (ctx?.profile && ctx.profile !== "chat")
				throw new Error("Private thoughts start only from a foreground conversation.")
			const sessionId = startThought(requiredStringArg(args.prompt, "prompt"), ctx ?? {})
			return {
				ok: true,
				text: "Private thought started. Any selected contribution returns to this conversation on its next generation.",
				data: { status: "pending", session_id: sessionId },
			}
		},
	},
	{
		name: "select_identity_references",
		definition: {
			type: "function",
			function: {
				name: "select_identity_references",
				description: "",
				parameters: {
					type: "object",
					properties: { prompt: { type: "string", minLength: 1, description: "" } },
					required: ["prompt"],
					additionalProperties: false,
				},
			},
		},
		execute: async (args, ctx) => {
			const data = await callSubconcious(
				{ prompt: requiredStringArg(args.prompt, "prompt"), temperature: 0, thinking: false, max_tokens: 512 },
				ctx?.signal,
			)
			return { ok: true, text: "Identity reference selection completed.", data: { ...data } }
		},
	},
]
