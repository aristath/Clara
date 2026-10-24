import { join } from "node:path"
import { PassThrough } from "node:stream"
import { appRoot } from "../core/app-root"
import { readFile, stat } from "node:fs/promises"
import { getAsset, getAssetPath, saveAssetBuffer } from "../chat/assets"
import { generateSpeech, createSpeechClonePrompt, speechVoices, type SpeechInput } from "../integrations/tts"
import { playAudioStream } from "../integrations/audio-output"
import { loadDeviceSettings } from "../core/settings"
import { llmString } from "../llm/strings"
import {
	optionalBooleanArg,
	optionalStringArg,
	requiredStringArg,
	stringArgOr,
	type BuiltinTool,
	type ToolContext,
	type ToolResult,
} from "./types"

import { speechGenerationOptions, speechGenerationParameters } from "./speech-parameters"

const stringOrBatch = () => ({
	anyOf: [{ type: "string" }, { type: "array", items: { type: "string" }, minItems: 1, maxItems: 8 }],
	description: "",
})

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
		execute: async (_args, ctx) =>
			`${await readFile(join(appRoot(), "docs", "qwen-tts.md"), "utf8")}\n\n${JSON.stringify(await speechVoices(ctx?.signal))}`,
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
						text: stringOrBatch(),
						mode: { type: "string", enum: ["custom", "design", "clone"], description: "" },
						language: stringOrBatch(),
						voice: stringOrBatch(),
						instructions: stringOrBatch(),
						voice_description: stringOrBatch(),
						reference_path: stringOrBatch(),
						reference_text: stringOrBatch(),
						filename: stringOrBatch(),
						voice_clone_prompt: stringOrBatch(),
						x_vector_only_mode: {
							anyOf: [
								{ type: "boolean" },
								{ type: "array", items: { type: "boolean" }, minItems: 1, maxItems: 8 },
							],
							description: "",
						},
						...speechGenerationParameters,
					},
					required: ["text"],
					additionalProperties: false,
				},
			},
		},
		execute: executeSpeech,
	},
	{
		name: "create_speech_clone_prompt",
		definition: {
			type: "function",
			function: {
				name: "create_speech_clone_prompt",
				description: "",
				parameters: {
					type: "object",
					properties: {
						reference_path: { type: "string", description: "" },
						reference_text: { type: "string", description: "" },
						x_vector_only_mode: { type: "boolean", description: "" },
					},
					required: ["reference_path"],
					additionalProperties: false,
				},
			},
		},
		execute: async (args, ctx) => {
			ctx?.signal?.throwIfAborted()
			const reference = await cloneReferenceInput(args)
			const bytes = await createSpeechClonePrompt(reference, ctx?.signal)
			const asset = await saveAssetBuffer(bytes, {
				filename: "clara-clone-prompt.json",
				mimeType: "application/vnd.clara.voice-clone-prompt+json",
				source: "tool",
				provenance: {
					tool: "create_speech_clone_prompt",
					job_id: ctx?.parentJobId ?? null,
					session_id: ctx?.sessionId ?? null,
					parameters: { ...args },
				},
			})
			return {
				ok: true,
				text: "Reusable voice clone prompt created. Pass its asset ID as voice_clone_prompt to generate_speech in clone mode. No speech was generated or played.",
				data: { voice_clone_prompt: asset.id, filename: asset.filename },
			}
		},
	},
]

async function executeSpeech(args: Record<string, unknown>, ctx?: ToolContext): Promise<ToolResult> {
	ctx?.signal?.throwIfAborted()
	const definition = speechTools.find((t) => t.name === "generate_speech")!.definition
	if (definition.type !== "function") throw new Error("Speech definition missing")
	const allowed = definition.function.parameters!.properties as Record<string, unknown>
	for (const key of Object.keys(args)) if (!(key in allowed)) throw new Error(`Unsupported speech parameter: ${key}`)
	if (Array.isArray(args.text)) return executeSpeechBatch(args, ctx)
	const controls = speechGenerationOptions(args)
	const text = requiredStringArg(args.text, "text")
	if (text.length > 2000) throw new Error("Speech text must be at most 2000 characters; split longer passages")
	const mode = stringArgOr(args.mode, "mode", "custom")
	if (mode !== "custom" && mode !== "design" && mode !== "clone") throw new Error("Invalid speech mode")
	const instructions = optionalStringArg(args.instructions, "instructions")
	if (instructions && instructions.length > 1000) throw new Error("instructions must be at most 1000 characters")
	const description = optionalStringArg(args.voice_description, "voice_description")
	if (description !== undefined && (mode !== "design" || description.length > 1000))
		throw new Error("voice_description is supported only in design mode, at most 1000 characters")
	const input: SpeechInput = {
		...controls,
		input: text,
		mode,
		language: stringArgOr(args.language, "language", "English"),
		instructions,
		voice_description: description,
	}
	const voice = optionalStringArg(args.voice, "voice")
	if (voice && mode !== "custom") throw new Error("voice is supported only in custom mode")
	if (voice?.trim()) input.voice = voice
	const referencePath = optionalStringArg(args.reference_path, "reference_path")
	const referenceText = optionalStringArg(args.reference_text, "reference_text")
	const clonePrompt = optionalStringArg(args.voice_clone_prompt, "voice_clone_prompt")
	const xVectorOnly = optionalBooleanArg(args.x_vector_only_mode, "x_vector_only_mode")
	if (mode === "clone") {
		if (instructions?.trim()) throw new Error("Clone mode does not support instructions")
		if (clonePrompt) {
			if (referencePath !== undefined || referenceText !== undefined || xVectorOnly !== undefined)
				throw new Error(
					"voice_clone_prompt replaces reference_path, reference_text and x_vector_only_mode; do not combine them",
				)
			const asset = getAsset(clonePrompt),
				path = getAssetPath(clonePrompt)
			if (!asset || !path || asset.mimeType !== "application/vnd.clara.voice-clone-prompt+json")
				throw new Error("voice_clone_prompt must be an owned prompt asset ID from create_speech_clone_prompt")
			if ((await stat(path)).size > 1024 * 1024) throw new Error("Clone prompt exceeds 1 MiB")
			const bytes = await readFile(path)
			if (bytes.length > 1024 * 1024) throw new Error("Clone prompt exceeds 1 MiB")
			input.voice_clone_prompt = JSON.parse(bytes.toString("utf8")) as Record<string, unknown>
		} else {
			Object.assign(input, await cloneReferenceInput(args))
		}
	} else if (
		referencePath !== undefined ||
		referenceText !== undefined ||
		clonePrompt !== undefined ||
		xVectorOnly !== undefined
	)
		throw new Error("Reference audio, prompt and x_vector_only_mode require clone mode")
	const filename = stringArgOr(args.filename, "filename", "clara-speech.wav")
	if (!filename.toLowerCase().endsWith(".wav") || filename.includes("/") || filename.includes("\\"))
		throw new Error("filename must be a WAV filename without a path")
	const autoPlay = !ctx?.mediaGenerationOnly && loadDeviceSettings().audioAutoPlay !== false
	const stream = new PassThrough({ highWaterMark: 32 * 1024 * 1024 })
	let playing: Promise<void> | undefined
	let playbackError: string | undefined
	const receive = autoPlay
		? (pcm: Buffer) => {
				if (playbackError) return Promise.resolve()
				playing ??= playAudioStream(stream, ctx?.signal).catch((error: unknown) => {
					playbackError = error instanceof Error ? error.message : String(error)
					stream.destroy()
				})
				if (!stream.destroyed) stream.write(pcm)
				return Promise.resolve()
			}
		: undefined
	let result: Awaited<ReturnType<typeof generateSpeech>>
	try {
		result = await generateSpeech(input, ctx?.signal, receive)
	} catch (error) {
		if (playing && !ctx?.signal?.aborted)
			throw new Error("Speech failed after streamed playback began. Do not automatically repeat the passage.", {
				cause: error,
			})
		throw error
	} finally {
		stream.end()
		await playing
	}
	let asset: Awaited<ReturnType<typeof saveAssetBuffer>>
	try {
		asset = await saveAssetBuffer(result.audio, {
			filename,
			mimeType: "audio/wav",
			source: "tool",
			provenance: {
				tool: "generate_speech",
				prompt: text,
				job_id: ctx?.parentJobId ?? null,
				session_id: ctx?.sessionId ?? null,
				parameters: {
					...args,
					...controls,
					mode,
					language: input.language,
					instructions: instructions ?? null,
					generation: result.metadata,
				},
			},
		})
	} catch (error) {
		throw new Error(
			"Speech completed but its audio could not be stored. Do not generate a duplicate automatically.",
			{ cause: error },
		)
	}
	let playback = "Automatic playback is disabled."
	if (autoPlay)
		playback = playbackError
			? `Audio is saved and attached, but playback failed: ${playbackError}. Do not regenerate it; use Play on Clara to retry playback.`
			: "Streamed on Clara's selected audio output while speech was generated."
	return {
		ok: true,
		text: `${llmString("tool_results.speech.generated", { asset_id: asset.id })} ${playback}${result.metadata.finish_reason === "length" ? " The token budget was reached; this clip may be incomplete. Increase max_new_tokens for a deliberate retry." : ""}`,
		data: { asset_id: asset.id, ...result.metadata },
		attachments: [{ assetId: asset.id, transcript: text }],
	}
}

async function cloneReferenceInput(
	args: Record<string, unknown>,
): Promise<Pick<SpeechInput, "reference_audio" | "reference_text" | "x_vector_only_mode">> {
	const path = requiredStringArg(args.reference_path, "reference_path")
	const xVectorOnly = optionalBooleanArg(args.x_vector_only_mode, "x_vector_only_mode")
	const transcript =
		xVectorOnly === true
			? optionalStringArg(args.reference_text, "reference_text")
			: requiredStringArg(args.reference_text, "reference_text")
	if (transcript && transcript.length > 2000) throw new Error("reference_text must be at most 2000 characters")
	const info = await stat(path)
	if (!info.isFile() || info.size > 10 * 1024 * 1024)
		throw new Error("Reference must be a local audio file at most 10 MiB")
	const bytes = await readFile(path)
	if (bytes.length > 10 * 1024 * 1024) throw new Error("Reference audio exceeds 10 MiB")
	return {
		reference_audio: bytes.toString("base64"),
		reference_text: transcript,
		...(xVectorOnly !== undefined ? { x_vector_only_mode: xVectorOnly } : {}),
	}
}

async function executeSpeechBatch(args: Record<string, unknown>, ctx?: ToolContext): Promise<ToolResult> {
	const texts = args.text as unknown[]
	if (!texts.length || texts.length > 8) throw new Error("A speech batch must contain 1-8 texts")
	const batchKeys = [
		"language",
		"voice",
		"instructions",
		"voice_description",
		"reference_path",
		"reference_text",
		"filename",
		"voice_clone_prompt",
		"x_vector_only_mode",
	]
	const entries = texts.map((text, index) => {
		requiredStringArg(text, "text")
		const entry: Record<string, unknown> = { ...args, text }
		for (const key of batchKeys) {
			const values = args[key]
			if (!Array.isArray(values)) continue
			if (values.length !== texts.length && values.length !== 1)
				throw new Error(`${key} must be a scalar, singleton list, or match the number of texts`)
			entry[key] = values[values.length === 1 ? 0 : index]
		}
		if (!Array.isArray(args.filename)) {
			const base = stringArgOr(args.filename, "filename", "clara-speech.wav")
			entry.filename = base.replace(/\.wav$/i, `-${index + 1}.wav`)
		}
		return entry
	})
	const attachments: NonNullable<ToolResult["attachments"]> = []
	const messages: string[] = []
	for (const entry of entries) {
		try {
			const result = await executeSpeech(entry, ctx)
			attachments.push(...(result.attachments ?? []))
			messages.push(result.text)
		} catch (error) {
			if (!attachments.length) throw error
			messages.push(
				`Batch stopped after ${attachments.length} completed clips: ${error instanceof Error ? error.message : String(error)}. Completed clips are already attached; do not regenerate the whole batch.`,
			)
			break
		}
	}
	return { ok: true, text: messages.join("\n"), attachments }
}
