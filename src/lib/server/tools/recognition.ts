import { listenToSpeech } from "../audio/listen"
import { loadDeviceSettings } from "../core/settings"
import { audioInputs } from "../integrations/audio-input"
import { recognitionStatus, type RecognitionOptions } from "../integrations/asr"
import { transcribeAudio } from "../audio/transcription"
import { optionalStringArg, optionalFiniteNumberArg, type BuiltinTool } from "./types"

const parameters = () => ({
	language: { type: "string", description: "" },
	context: { type: "string", description: "" },
	max_new_tokens: { type: "integer", minimum: 1, description: "" },
})

function options(args: Record<string, unknown>): RecognitionOptions {
	const language = optionalStringArg(args.language, "language")?.trim()
	const context = optionalStringArg(args.context, "context")
	const max = optionalFiniteNumberArg(args.max_new_tokens, "max_new_tokens")
	if (max !== undefined && (!Number.isSafeInteger(max) || max < 1))
		throw new Error("max_new_tokens must be a positive safe integer")
	return {
		...(language && language.toLowerCase() !== "auto" ? { language } : {}),
		...(context !== undefined ? { context } : {}),
		...(max !== undefined ? { max_new_tokens: max } : {}),
	}
}

export const recognitionTools: BuiltinTool[] = [
	{
		name: "speech_inputs",
		definition: {
			type: "function",
			function: {
				name: "speech_inputs",
				description: "",
				parameters: { type: "object", properties: {}, additionalProperties: false },
			},
		},
		execute: async (_args, ctx) => ({
			ok: true,
			text: "Clara's microphones and speech recognition capabilities.",
			data: {
				...(await audioInputs()),
				selected_inputs: loadDeviceSettings().audioInputDevices ?? [],
				recognition: await recognitionStatus(ctx?.signal),
			},
		}),
	},
	{
		name: "transcribe_audio",
		definition: {
			type: "function",
			function: {
				name: "transcribe_audio",
				description: "",
				parameters: {
					type: "object",
					properties: {
						audio_path: { type: "string", description: "" },
						asset_id: { type: "string", description: "" },
						...parameters(),
					},
					additionalProperties: false,
				},
			},
		},
		execute: async (args, ctx) => {
			const result = await transcribeAudio(
				{
					audioPath: optionalStringArg(args.audio_path, "audio_path"),
					assetId: optionalStringArg(args.asset_id, "asset_id"),
				},
				options(args),
				ctx?.signal,
			)
			return { ok: true, text: result.transcript || "No speech detected.", data: { ...result } }
		},
	},
	{
		name: "listen_to_speech",
		definition: {
			type: "function",
			function: {
				name: "listen_to_speech",
				description: "",
				parameters: {
					type: "object",
					properties: {
						duration_seconds: { type: "integer", minimum: 1, description: "" },
						...parameters(),
					},
					additionalProperties: false,
				},
			},
		},
		execute: async (args, ctx) => {
			const recognition = options(args)
			const duration = optionalFiniteNumberArg(args.duration_seconds, "duration_seconds") ?? 5
			const recording = await listenToSpeech(duration, undefined, recognition, ctx?.signal)
			try {
				if (!recording.transcript) throw new Error(recording.error ?? "Transcription failed")
				const result = recording.transcript
				return {
					ok: true,
					text: result.transcript || "No speech detected.",
					data: { ...result, microphone: recording.microphone, asset_id: recording.asset.id },
				}
			} catch (err) {
				return {
					ok: true,
					text: `Transcription failed: ${err instanceof Error ? err.message : String(err)}. The recording is saved for retry. Do not record again automatically; use transcribe_audio with this asset_id to retry.`,
					data: { asset_id: recording.asset.id, transcriptionStatus: "error" },
				}
			}
		},
	},
]
