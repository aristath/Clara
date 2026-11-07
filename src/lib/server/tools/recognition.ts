import { listenToSpeech } from "../audio/listen"
import { transcribeAudio } from "../audio/transcription"
import { loadDeviceSettings } from "../core/settings"
import { recognitionStatus, type RecognitionOptions } from "../integrations/asr"
import { audioInputs } from "../integrations/audio-input"
import { builtinToolDefinition } from "./native-registry.ts"
import { optionalFiniteNumberArg, optionalStringArg, type BuiltinTool } from "./types"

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
		get definition() {
			return builtinToolDefinition("speech_inputs")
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
		get definition() {
			return builtinToolDefinition("transcribe_audio")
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
		get definition() {
			return builtinToolDefinition("listen_to_speech")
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
