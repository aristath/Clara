import { callSlm, type SlmOptions } from "../integrations/slm"
import { llmString } from "../llm/strings"
import { requiredStringArg, type BuiltinTool } from "./types"

export const slmTools: BuiltinTool[] = [
	{
		name: "call_slm",
		definition: {
			type: "function",
			function: {
				name: "call_slm",
				description: "",
				parameters: {
					type: "object",
					properties: {
						prompt: { type: "string", minLength: 1, maxLength: 48000, description: "" },
						system_prompt: { type: "string", minLength: 1, maxLength: 8000, description: "" },
						output_type: { type: "string", enum: ["text", "json"], description: "" },
						json_schema: { type: "object", description: "" },
						max_tokens: { type: "integer", minimum: 1, maximum: 4096, description: "" },
						temperature: { type: "number", minimum: 0, maximum: 2, description: "" },
					},
					required: ["prompt"],
					additionalProperties: false,
				},
			},
		},
		execute: async (args, ctx) => {
			const options: SlmOptions = { prompt: requiredStringArg(args.prompt, "prompt") }
			if (options.prompt.length > 48000) throw new Error("prompt exceeds 48000 characters")
			if (args.system_prompt !== undefined) {
				options.system_prompt = requiredStringArg(args.system_prompt, "system_prompt")
				if (options.system_prompt.length > 8000) throw new Error("system_prompt exceeds 8000 characters")
			}
			if (args.output_type !== undefined && args.output_type !== "text" && args.output_type !== "json")
				throw new Error("output_type must be text or json")
			options.output_type = args.output_type ?? "json"
			if (args.json_schema !== undefined) {
				if (!args.json_schema || typeof args.json_schema !== "object" || Array.isArray(args.json_schema))
					throw new Error("json_schema must be an object")
				if (options.output_type !== "json") throw new Error("json_schema requires output_type=json")
				if (JSON.stringify(args.json_schema).length > 16000)
					throw new Error("json_schema exceeds 16000 characters")
				options.json_schema = args.json_schema as Record<string, unknown>
			}
			const maxTokens = args.max_tokens ?? 256
			if (!Number.isSafeInteger(maxTokens) || (maxTokens as number) < 1 || (maxTokens as number) > 4096)
				throw new Error("max_tokens must be an integer from 1 through 4096")
			options.max_tokens = maxTokens as number
			const temperature = args.temperature ?? 0
			if (typeof temperature !== "number" || !Number.isFinite(temperature) || temperature < 0 || temperature > 2)
				throw new Error("temperature must be from 0 through 2")
			options.temperature = temperature
			const data = await callSlm(options, ctx?.signal)
			return { ok: true, text: llmString("tool_results.slm.completed"), data: { ...data } }
		},
	},
]
