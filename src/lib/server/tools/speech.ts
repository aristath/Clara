import { readFile, stat } from "node:fs/promises"
import { saveAssetBuffer } from "../chat/assets"
import { generateSpeech, speechVoices, type SpeechInput } from "../integrations/tts"
import { playAudioAsset } from "../integrations/audio-output"
import { loadDeviceSettings } from "../core/settings"
import { llmString } from "../llm/strings"
import { optionalStringArg, requiredStringArg, stringArgOr, type BuiltinTool } from "./types"

export const speechTools: BuiltinTool[] = [
	{
		name: "speech_voices",
		definition: {
			type: "function",
			function: {
				name: "speech_voices",
				description: "",
				parameters: { type: "object", properties: {}, additionalProperties: false },
			},
		},
		execute: async (_args, ctx) => JSON.stringify(await speechVoices(ctx?.signal)),
	},
	{
		name: "generate_speech",
		definition: {
			type: "function",
			function: {
				name: "generate_speech",
				description: "",
				parameters: {
					type: "object",
					properties: {
						text: { type: "string", description: "" },
						mode: { type: "string", enum: ["custom", "design", "clone"], description: "" },
						language: { type: "string", description: "" },
						voice: { type: "string", description: "" },
						instructions: { type: "string", description: "" },
						reference_path: { type: "string", description: "" },
						reference_text: { type: "string", description: "" },
						filename: { type: "string", description: "" },
					},
					required: ["text"],
					additionalProperties: false,
				},
			},
		},
		execute: async (args, ctx) => {
			ctx?.signal?.throwIfAborted()
			const text = requiredStringArg(args.text, "text")
			if (text.length > 2000)
				throw new Error("Speech text must be at most 2000 characters; split longer passages")
			const mode = stringArgOr(args.mode, "mode", "custom")
			if (mode !== "custom" && mode !== "design" && mode !== "clone") throw new Error("Invalid speech mode")
			const instructions = optionalStringArg(args.instructions, "instructions")
			if (instructions && instructions.length > 1000)
				throw new Error("instructions must be at most 1000 characters")
			if (mode === "design" && !instructions?.trim())
				throw new Error("Voice design requires instructions describing the voice")
			const input: SpeechInput = {
				input: text,
				mode,
				language: stringArgOr(args.language, "language", "Auto"),
				instructions,
			}
			const voice = optionalStringArg(args.voice, "voice")
			if (voice && mode !== "custom") throw new Error("voice is supported only in custom mode")
			if (voice?.trim()) input.voice = voice
			const referencePath = optionalStringArg(args.reference_path, "reference_path")
			const referenceText = optionalStringArg(args.reference_text, "reference_text")
			if (mode === "clone") {
				const path = requiredStringArg(referencePath, "reference_path")
				const transcript = requiredStringArg(referenceText, "reference_text")
				if (transcript.length > 2000) throw new Error("reference_text must be at most 2000 characters")
				if (instructions?.trim()) throw new Error("Clone mode does not support instructions")
				const info = await stat(path)
				if (!info.isFile() || info.size > 10 * 1024 * 1024)
					throw new Error("Reference must be a local audio file at most 10 MiB")
				const bytes = await readFile(path)
				if (bytes.length > 10 * 1024 * 1024) throw new Error("Reference audio exceeds 10 MiB")
				input.reference_audio = bytes.toString("base64")
				input.reference_text = transcript
			} else if (referencePath !== undefined || referenceText !== undefined)
				throw new Error("References require clone mode")
			const filename = stringArgOr(args.filename, "filename", "clara-speech.wav")
			if (!filename.toLowerCase().endsWith(".wav") || filename.includes("/") || filename.includes("\\"))
				throw new Error("filename must be a WAV filename without a path")
			const buffer = await generateSpeech(input, ctx?.signal)
			let asset: Awaited<ReturnType<typeof saveAssetBuffer>>
			try {
				asset = await saveAssetBuffer(buffer, { filename, mimeType: "audio/wav", source: "tool" })
			} catch (error) {
				throw new Error(
					"Speech completed but its audio could not be stored. Do not generate a duplicate automatically.",
					{ cause: error },
				)
			}
			let playback = "Automatic playback is disabled."
			if (loadDeviceSettings().audioAutoPlay !== false) {
				try {
					await playAudioAsset(asset.id, ctx?.signal)
					playback = "Played on Clara's selected audio output."
				} catch (err) {
					playback = `Audio is saved and attached, but playback failed: ${err instanceof Error ? err.message : String(err)}. Do not regenerate it; use Play on Clara to retry playback.`
				}
			}
			return {
				ok: true,
				text: `${llmString("tool_results.speech.generated", { asset_id: asset.id })} ${playback}`,
				attachments: [{ assetId: asset.id, transcript: text }],
			}
		},
	},
]
