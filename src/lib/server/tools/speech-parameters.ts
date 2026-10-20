import { optionalBooleanArg, optionalFiniteNumberArg } from "./types"

/** Parameters actually consumed by the installed Qwen3-TTS generation implementation. */
export const speechGenerationParameters = {
	seed: { type: "integer", minimum: 0, maximum: 4294967295, description: "" },
	non_streaming_mode: { type: "boolean", description: "" },
	do_sample: { type: "boolean", description: "" },
	top_k: { type: "integer", minimum: 0, description: "" },
	top_p: { type: "number", exclusiveMinimum: 0, maximum: 1, description: "" },
	temperature: { type: "number", exclusiveMinimum: 0, description: "" },
	repetition_penalty: { type: "number", exclusiveMinimum: 0, description: "" },
	subtalker_dosample: { type: "boolean", description: "" },
	subtalker_top_k: { type: "integer", minimum: 0, description: "" },
	subtalker_top_p: { type: "number", exclusiveMinimum: 0, maximum: 1, description: "" },
	subtalker_temperature: { type: "number", exclusiveMinimum: 0, description: "" },
	max_new_tokens: { type: "integer", minimum: 2, maximum: 8192, description: "" },
	eos_token_id: { type: "integer", minimum: 0, maximum: 3071, description: "" },
} as const

export interface SpeechGenerationOptions {
	seed?: number
	non_streaming_mode?: boolean
	do_sample?: boolean
	top_k?: number
	top_p?: number
	temperature?: number
	repetition_penalty?: number
	subtalker_dosample?: boolean
	subtalker_top_k?: number
	subtalker_top_p?: number
	subtalker_temperature?: number
	max_new_tokens?: number
	eos_token_id?: number
}

export function speechGenerationOptions(args: Record<string, unknown>): SpeechGenerationOptions {
	const options: Record<string, number | boolean> = {}
	for (const [key, schema] of Object.entries(speechGenerationParameters)) {
		if (schema.type === "boolean") {
			const value = optionalBooleanArg(args[key], key)
			if (value !== undefined) options[key] = value
			continue
		}
		const value = optionalFiniteNumberArg(args[key], key)
		if (value === undefined) continue
		if (schema.type === "integer" && !Number.isInteger(value)) throw new Error(`${key} must be an integer`)
		if (
			("minimum" in schema && value < schema.minimum) ||
			("exclusiveMinimum" in schema && value <= schema.exclusiveMinimum) ||
			("maximum" in schema && value > schema.maximum)
		)
			throw new Error(`${key} is outside its documented range`)
		options[key] = value
	}
	return options
}
