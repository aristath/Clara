import { higgsEmotions, higgsStyles, higgsProsody, validateHiggsText } from "./higgs-controls"
import { readFile, stat } from "node:fs/promises"
import { join } from "node:path"
import { appRoot } from "../core/app-root"
import { saveAssetBuffer } from "../chat/assets"
import { generateHiggsSpeech, higgsSpeechInfo, type HiggsSpeechInput } from "../integrations/higgs-tts"
import { playAudioAsset } from "../integrations/audio-output"
import { loadDeviceSettings } from "../core/settings"
import {
	optionalBooleanArg,
	optionalFiniteNumberArg,
	optionalStringArg,
	requiredStringArg,
	stringArgOr,
	type BuiltinTool,
	type ToolContext,
	type ToolResult,
} from "./types"

export const higgsParameters = {
	text: { type: "string", description: "" },
	emotion: { type: "string", enum: higgsEmotions, description: "" },
	style: { type: "string", enum: higgsStyles, description: "" },
	prosody: { type: "array", items: { type: "string", enum: higgsProsody }, description: "" },
	reference_path: { type: "string", description: "" },
	reference_text: { type: "string", description: "" },
	reference_codes: {
		type: "array",
		minItems: 1,
		maxItems: 750,
		items: { type: "array", minItems: 8, maxItems: 8, items: { type: "integer", minimum: 0, maximum: 1023 } },
		description: "",
	},
	use_default_reference: { type: "boolean", description: "" },
	temperature: { type: "number", minimum: 0, description: "" },
	top_p: { type: "number", exclusiveMinimum: 0, maximum: 1, description: "" },
	top_k: { type: "integer", minimum: 0, description: "" },
	max_new_tokens: { type: "integer", minimum: 8, maximum: 8192, description: "" },
	seed: { type: "integer", minimum: 0, maximum: 4294967295, description: "" },
	filename: { type: "string", description: "" },
} as const

export const speechTools: BuiltinTool[] = [
	{
		name: "higgs_speech_info",
		definition: {
			type: "function",
			function: {
				name: "higgs_speech_info",
				description: "",
				parameters: { type: "object", properties: {}, additionalProperties: false },
			},
		},
		execute: async (_args, ctx) => {
			const info = (await higgsSpeechInfo(ctx?.signal)) as Record<string, unknown>
			const guide = await readFile(join(appRoot(), "docs", "higgs-tts.md"), "utf8")
			const controls = Object.fromEntries(
				[
					"default_voice",
					"generation_defaults",
					"emotions",
					"styles",
					"prosody",
					"inline_prosody",
					"sound_effects",
				].map((key) => [key, info[key]]),
			)
			return `${guide}\n\n## Currently available controls and defaults\n\n${JSON.stringify(controls, null, 2)}`
		},
	},
	{
		name: "generate_higgs_speech",
		definition: {
			type: "function",
			function: {
				name: "generate_higgs_speech",
				description: "",
				parameters: {
					type: "object",
					properties: higgsParameters,
					required: ["text"],
					additionalProperties: false,
				},
			},
		},
		execute: executeSpeech,
	},
]

async function executeSpeech(args: Record<string, unknown>, ctx?: ToolContext): Promise<ToolResult> {
	ctx?.signal?.throwIfAborted()
	// Also reject retired Qwen options in direct/playbook invocations, which can bypass JSON Schema.
	for (const key of Object.keys(args))
		if (!(key in higgsParameters)) throw new Error(`Unsupported Higgs speech parameter: ${key}`)
	const text = requiredStringArg(args.text, "text")
	validateHiggsText(text)
	const input: HiggsSpeechInput = { input: text }
	for (const [key, values] of [
		["emotion", higgsEmotions],
		["style", higgsStyles],
	] as const) {
		const value = optionalStringArg(args[key], key)
		if (value !== undefined) {
			if (!values.includes(value)) throw new Error(`Unsupported ${key}: ${value}`)
			input[key] = value
		}
	}
	if (args.prosody !== undefined) {
		if (
			!Array.isArray(args.prosody) ||
			args.prosody.some((v) => typeof v !== "string" || !higgsProsody.includes(v))
		)
			throw new Error("prosody must contain supported Higgs delivery controls; put pauses inline in text")
		input.prosody = args.prosody as string[]
	}
	for (const key of ["temperature", "top_p", "top_k", "max_new_tokens", "seed"] as const) {
		const value = optionalFiniteNumberArg(args[key], key)
		if (value === undefined) continue
		const schema = higgsParameters[key]
		if (
			(schema.type === "integer" && !Number.isInteger(value)) ||
			("minimum" in schema && value < schema.minimum) ||
			("exclusiveMinimum" in schema && value <= schema.exclusiveMinimum) ||
			("maximum" in schema && value > schema.maximum)
		)
			throw new Error(`${key} is outside its documented range`)
		input[key] = value
	}
	input.use_default_reference = optionalBooleanArg(args.use_default_reference, "use_default_reference")
	input.reference_text = optionalStringArg(args.reference_text, "reference_text")
	const referencePath = optionalStringArg(args.reference_path, "reference_path")
	if (args.reference_codes !== undefined) {
		const codes = args.reference_codes
		if (
			!Array.isArray(codes) ||
			codes.length < 1 ||
			codes.length > 750 ||
			codes.some(
				(row) =>
					!Array.isArray(row) ||
					row.length !== 8 ||
					row.some((v) => !Number.isInteger(v) || v < 0 || v > 1023),
			)
		)
			throw new Error("reference_codes must have shape [1..750,8], integer codes 0..1023")
		if (referencePath !== undefined) throw new Error("reference_path and reference_codes are alternatives")
		input.reference_codes = codes as number[][]
	}
	if (referencePath !== undefined) {
		const info = await stat(referencePath)
		if (!info.isFile() || info.size > 10 * 1024 * 1024)
			throw new Error("Reference must be a local audio file at most 10 MiB")
		const bytes = await readFile(referencePath)
		if (bytes.length > 10 * 1024 * 1024) throw new Error("Reference audio exceeds 10 MiB")
		input.reference_audio = bytes.toString("base64")
	}
	if (input.reference_text && !referencePath && !input.reference_codes && input.use_default_reference === false)
		throw new Error("reference_text requires reference audio or codes")
	const filename = stringArgOr(args.filename, "filename", "clara-higgs-speech.wav")
	if (!filename.toLowerCase().endsWith(".wav") || filename.includes("/") || filename.includes("\\"))
		throw new Error("filename must be a WAV filename without a path")
	const result = await generateHiggsSpeech(input, ctx?.signal)
	let asset: Awaited<ReturnType<typeof saveAssetBuffer>>
	try {
		asset = await saveAssetBuffer(result.audio, {
			filename,
			mimeType: "audio/wav",
			source: "tool",
			provenance: {
				tool: "generate_higgs_speech",
				prompt: text,
				job_id: ctx?.parentJobId ?? null,
				session_id: ctx?.sessionId ?? null,
				parameters: { ...args, model: "bosonai/higgs-tts-3-4b", generation: result.metadata },
			},
		})
	} catch (error) {
		throw new Error(
			"Speech completed but its audio could not be stored. Do not generate a duplicate automatically.",
			{ cause: error },
		)
	}
	let playback = "Automatic playback is disabled."
	if (!ctx?.mediaGenerationOnly && loadDeviceSettings().audioAutoPlay !== false) {
		try {
			await playAudioAsset(asset.id, ctx?.signal)
			playback = "Played on Clara's selected audio output."
		} catch (error) {
			playback = `Audio is saved and attached, but playback failed: ${error instanceof Error ? error.message : String(error)}. Do not regenerate; use Play on Clara to retry playback.`
		}
	}
	const truncated =
		result.metadata.finish_reason === "length"
			? " The token budget was reached; this clip may be incomplete. Increase max_new_tokens for a deliberate retry."
			: ""
	return {
		ok: true,
		text: `Speech saved as ${asset.id}. ${playback}${truncated}`,
		data: { asset_id: asset.id, ...result.metadata },
		attachments: [{ assetId: asset.id, transcript: text.replace(/<\|[^|]+\|>/g, "") }],
	}
}
