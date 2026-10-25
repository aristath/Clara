import { randomUUID } from "node:crypto"
import { join } from "node:path"
import { SPEECH_RECIPE_MIME, speechSettings, speechInput, isSpeechPlayback } from "@clara/shared/speech"
import { appRoot } from "../core/app-root"
import { readFile, stat } from "node:fs/promises"
import { getAsset, getAssetPath, saveAssetBuffer } from "../chat/assets"
import {
	prepareSpeech,
	speechAudio,
	createSpeechClonePrompt,
	speechVoices,
	type SpeechInput,
} from "../integrations/tts"
import { playSpeechOnDisplay } from "../display/client"
import { playSpeech } from "../integrations/speech-replay"
import { loadDeviceSettings } from "../core/settings"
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
						output: { type: "string", enum: ["clara", "phone"], description: "" },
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
			const reference = await cloneReferenceInput(args, ctx?.signal)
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
	const output = stringArgOr(args.output, "output", "clara")
	if (!["clara", "phone"].includes(output)) throw new Error("output must be clara or phone")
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
			Object.assign(input, await cloneReferenceInput(args, ctx?.signal))
		}
	} else if (
		referencePath !== undefined ||
		referenceText !== undefined ||
		clonePrompt !== undefined ||
		xVectorOnly !== undefined
	)
		throw new Error("Reference audio, prompt and x_vector_only_mode require clone mode")
	const embedded = !!ctx?.sessionId && !ctx.mediaGenerationOnly
	const filename = stringArgOr(args.filename, "filename", "clara-speech.json")
	if (!embedded && (!filename.toLowerCase().endsWith(".json") || filename.includes("/") || filename.includes("\\")))
		throw new Error("filename must be a JSON filename without a path")
	const autoPlay = !ctx?.mediaGenerationOnly && loadDeviceSettings().audioAutoPlay !== false
	// Resolve delivery defaults; persist only words and voice/delivery choices.
	// Replay uses the current service with fresh sampling, without a model lock.
	if (input.reference_audio) {
		// Keep a compact, self-contained voice prompt in the message instead of
		// copying the original recording's base64 bytes into every replay event.
		input.voice_clone_prompt = JSON.parse(
			(
				await createSpeechClonePrompt(
					{
						reference_audio: input.reference_audio,
						reference_text: input.reference_text,
						x_vector_only_mode: input.x_vector_only_mode,
					},
					ctx?.signal,
				)
			).toString("utf8"),
		) as Record<string, unknown>
		delete input.reference_audio
		delete input.reference_text
		delete input.x_vector_only_mode
	}
	const prepared = await prepareSpeech(input, ctx?.signal)
	const speech = { text, ...speechSettings(prepared) }
	const asset = embedded
		? { id: randomUUID() }
		: await saveAssetBuffer(Buffer.from(JSON.stringify(speech)), {
				filename,
				mimeType: SPEECH_RECIPE_MIME,
				source: "tool",
				provenance: {
					tool: "generate_speech",
					prompt: text,
					job_id: ctx?.parentJobId ?? null,
					session_id: ctx?.sessionId ?? null,
					parameters: { ...args, ...input },
				},
			})
	let metadata: Record<string, unknown> = {}
	let playback = "Speech ready. Automatic playback is disabled; Play generates and streams it."
	let ok = true
	if (autoPlay) {
		try {
			metadata = await (output === "phone" ? playSpeechOnDisplay : playSpeech)(speech, ctx?.signal, controls)
			playback = output === "phone" ? "Speech streamed on the phone." : "Speech streamed on Clara."
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error)
			if (ctx?.signal?.aborted) throw error
			ok = message === "Playback stopped"
			playback = ok
				? "Speech stopped. Replay data kept in the message."
				: `Speech playback failed: ${message}. Use Play to retry deliberately. Do not automatically repeat the passage.`
		}
	}
	return {
		ok,
		text: `${playback}${metadata.finish_reason === "length" ? " The token budget was reached; this passage may be incomplete." : ""}`,
		data: {
			...(embedded ? { speech_id: asset.id } : { asset_id: asset.id }),
			speech: true,
			played: autoPlay && ok && Object.keys(metadata).length > 0,
			...metadata,
		},
		attachments: [{ assetId: asset.id, transcript: text, ...(embedded ? { speech: speechSettings(speech) } : {}) }],
	}
}

async function cloneReferenceInput(
	args: Record<string, unknown>,
	signal?: AbortSignal,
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
	let bytes = await readFile(path)
	// A designed voice can still be reused as a clone reference. Materialize
	// only a bounded in-memory reference, never a permanent recording.
	if (path.endsWith(".json")) {
		const speech: unknown = JSON.parse(bytes.toString("utf8"))
		if (!isSpeechPlayback(speech)) throw new Error("Reference JSON is not a speech recipe")
		const chunks: Buffer[] = []
		let size = 0
		for await (const pcm of speechAudio(speechInput(speech), signal)) {
			size += pcm.length
			if (size > 24000 * 2 * 30) throw new Error("Clone reference must be at most 30 seconds")
			chunks.push(pcm)
		}
		const header = Buffer.alloc(44)
		header.write("RIFF")
		header.writeUInt32LE(size + 36, 4)
		header.write("WAVEfmt ", 8)
		header.writeUInt32LE(16, 16)
		header.writeUInt16LE(1, 20)
		header.writeUInt16LE(1, 22)
		header.writeUInt32LE(24000, 24)
		header.writeUInt32LE(48000, 28)
		header.writeUInt16LE(2, 32)
		header.writeUInt16LE(16, 34)
		header.write("data", 36)
		header.writeUInt32LE(size, 40)
		bytes = Buffer.concat([header, ...chunks])
	}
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
			const base = stringArgOr(args.filename, "filename", "clara-speech.json")
			entry.filename = base.replace(/\.json$/i, `-${index + 1}.json`)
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
			if (!result.ok) return { ok: false, text: messages.join("\n"), attachments }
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
