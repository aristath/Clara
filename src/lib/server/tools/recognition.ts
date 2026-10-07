import { listenToSpeech } from "../audio/listen"
import { loadDeviceSettings } from "../core/settings"
import { audioInputs } from "../integrations/audio-input"
import { recognitionStatus, type RecognitionOptions } from "../integrations/asr"
import { transcriptionConfig, transcribeWorkspaceAudio, transcribeOwnedAudioAsset } from "../audio/transcription"
import { inspectWorkspaceFile } from "../files/workspace"
import { createHash } from "node:crypto"
import { createReadStream } from "node:fs"
import { optionalStringArg, optionalFiniteNumberArg, type BuiltinTool } from "./types"

const parameters = () => ({
	language: { type: "string", description: "" },
	context: { type: "string", maxLength: 2000, description: "" },
	max_new_tokens: { type: "integer", minimum: 64, maximum: 4096, description: "" },
})

function options(args: Record<string, unknown>): RecognitionOptions {
	const language = optionalStringArg(args.language, "language")?.trim()
	const context = optionalStringArg(args.context, "context")
	if (context && context.length > 2000) throw new Error("context must be at most 2000 characters")
	const max = optionalFiniteNumberArg(args.max_new_tokens, "max_new_tokens")
	if (max !== undefined && (!Number.isInteger(max) || max < 64 || max > 4096))
		throw new Error("max_new_tokens must be an integer from 64 to 4096")
	return {
		...(language && language.toLowerCase() !== "auto" ? { language } : {}),
		...(context !== undefined ? { context } : {}),
		...(max !== undefined ? { max_new_tokens: max } : {}),
	}
}

function qwenConfig() {
	return { ...transcriptionConfig(), backend: "qwen" as const, modelName: "Qwen3-ASR-1.7B" }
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
				selected_input: loadDeviceSettings().audioInputDevice ?? "",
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
			const path = optionalStringArg(args.audio_path, "audio_path"),
				id = optionalStringArg(args.asset_id, "asset_id")
			if (Boolean(path?.trim()) === Boolean(id?.trim()))
				throw new Error("Supply exactly one of audio_path or asset_id")
			const opts = { config: qwenConfig(), recognition: options(args), signal: ctx?.signal }
			let result
			if (id) result = await transcribeOwnedAudioAsset(id, opts)
			else {
				const file = await inspectWorkspaceFile(path!)
				if (!file.mimeType.startsWith("audio/") || file.sizeBytes > 64 * 1024 * 1024)
					throw new Error("Audio must be a workspace audio file of at most 64 MiB")
				const hash = createHash("sha256")
				for await (const chunk of createReadStream(file.absolutePath)) {
					ctx?.signal?.throwIfAborted()
					hash.update(chunk as Buffer)
				}
				result = await transcribeWorkspaceAudio(path!, hash.digest("hex"), opts)
			}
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
						duration_seconds: { type: "integer", minimum: 1, maximum: 120, description: "" },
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
					attachments: [{ assetId: recording.asset.id, transcript: result.transcript }],
				}
			} catch (err) {
				return {
					ok: true,
					text: `Recording saved and attached, but transcription failed: ${err instanceof Error ? err.message : String(err)}. Do not record again automatically; use transcribe_audio with this asset_id to retry.`,
					data: { asset_id: recording.asset.id, transcriptionStatus: "error" },
					attachments: [{ assetId: recording.asset.id }],
				}
			}
		},
	},
]
