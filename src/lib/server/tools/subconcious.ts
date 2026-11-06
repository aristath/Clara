import { callSubconcious } from "../integrations/subconcious"
import { builtinToolDefinition } from "./native-registry.ts"
import { requiredStringArg, type BuiltinTool } from "./types"

export const subconciousTools: BuiltinTool[] = [
	{
		name: "select_identity_references",
		get definition() {
			return builtinToolDefinition("select_identity_references")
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
