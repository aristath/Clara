import { callSubconcious } from "../integrations/subconcious"
import { requiredStringArg, type BuiltinTool } from "./types"

export const subconciousTools: BuiltinTool[] = [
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
