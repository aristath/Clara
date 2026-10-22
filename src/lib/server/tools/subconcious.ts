import { callSubconcious, type SubconciousOptions } from "../integrations/subconcious"
import { llmString } from "../llm/strings"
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
					properties: {
						prompt: { type: "string", minLength: 1, description: "" },
						system_prompt: { type: "string", description: "" },
						max_tokens: { type: "integer", minimum: 1, description: "" },
						temperature: { type: "number", minimum: 0, description: "" },
						thinking: { type: "boolean", description: "" },
					},
					required: ["prompt"],
					additionalProperties: false,
				},
			},
		},
		execute: async (args, ctx) => {
			const options: SubconciousOptions = { prompt: requiredStringArg(args.prompt, "prompt") }
			if (args.system_prompt !== undefined) {
				if (typeof args.system_prompt !== "string") throw new Error("system_prompt must be a string")
				options.system_prompt = args.system_prompt
			}
			if (args.max_tokens !== undefined) {
				if (!Number.isSafeInteger(args.max_tokens) || (args.max_tokens as number) < 1)
					throw new Error("max_tokens must be a positive integer")
				options.max_tokens = args.max_tokens as number
			}
			if (args.temperature !== undefined) {
				if (typeof args.temperature !== "number" || !Number.isFinite(args.temperature) || args.temperature < 0)
					throw new Error("temperature must be a finite nonnegative number")
				options.temperature = args.temperature
			}
			if (args.thinking !== undefined) {
				if (typeof args.thinking !== "boolean") throw new Error("thinking must be a boolean")
				options.thinking = args.thinking
			}
			const data = await callSubconcious(options, ctx?.signal)
			return { ok: true, text: llmString("tool_results.subconcious.completed"), data: { ...data } }
		},
	},
]
