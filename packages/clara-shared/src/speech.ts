/** Generated speech stores words and delivery choices, never generated audio. */
export const SPEECH_RECIPE_MIME = "audio/vnd.clara.speech+json"
export const SPEECH_BUFFER_BYTES = 24000 * 2 * 1.5

export interface SpeechInput {
	input: string
	mode: "custom" | "design" | "clone"
	language: string
	voice?: string
	instructions?: string
	voice_description?: string
	reference_audio?: string
	reference_text?: string
	x_vector_only_mode?: boolean
	voice_clone_prompt?: Record<string, unknown>
	seed?: number
	do_sample?: boolean
	temperature?: number
	top_k?: number
	top_p?: number
	repetition_penalty?: number
	max_new_tokens?: number
}

/** Per-utterance choices; playback uses fresh sampling from the current service. */
export type SpeechSettings = Pick<
	SpeechInput,
	"mode" | "language" | "voice" | "instructions" | "voice_description" | "voice_clone_prompt"
>
export interface SpeechPlayback extends SpeechSettings {
	text: string
}

export function speechSettings(input: SpeechSettings): SpeechSettings {
	return {
		mode: input.mode,
		language: input.language,
		...(input.voice ? { voice: input.voice } : {}),
		...(input.instructions ? { instructions: input.instructions } : {}),
		...(input.voice_description ? { voice_description: input.voice_description } : {}),
		...(input.voice_clone_prompt ? { voice_clone_prompt: input.voice_clone_prompt } : {}),
	}
}
export function isSpeechSettings(value: unknown): value is SpeechSettings {
	if (!value || typeof value !== "object" || Array.isArray(value)) return false
	const settings = value as Partial<SpeechSettings>
	return typeof settings.language === "string" && ["custom", "design", "clone"].includes(String(settings.mode))
}
export function isSpeechPlayback(value: unknown): value is SpeechPlayback {
	return (
		isSpeechSettings(value) &&
		typeof (value as SpeechPlayback).text === "string" &&
		!!(value as SpeechPlayback).text.trim()
	)
}
export function speechInput(speech: SpeechPlayback): SpeechInput {
	return { input: speech.text, ...speechSettings(speech) }
}

/** Bounded producer/consumer buffer. Refill after starvation; never skip PCM. */
export async function* bufferedPcm(
	source: AsyncIterable<Uint8Array>,
	signal: AbortSignal,
	bufferBytes = SPEECH_BUFFER_BYTES,
): AsyncGenerator<Uint8Array, void> {
	const queue: Uint8Array[] = []
	let bytes = 0
	let ended = false
	let failure: Error | undefined
	let wake: (() => void) | undefined
	const changed = () => wake?.()
	const wait = () =>
		new Promise<void>((resolve) => {
			wake = resolve
		})
	signal.addEventListener("abort", changed)
	const producer = (async () => {
		try {
			for await (const chunk of source) {
				while (bytes >= bufferBytes * 2 && !signal.aborted) await wait()
				if (ended) return
				signal.throwIfAborted()
				queue.push(chunk)
				bytes += chunk.length
				changed()
			}
		} catch (error) {
			failure = error instanceof Error ? error : new Error(String(error))
		} finally {
			ended = true
			changed()
		}
	})()
	let filling = true
	try {
		for (;;) {
			signal.throwIfAborted()
			if (!bytes) filling = true
			while (!ended && (filling ? bytes < bufferBytes : !bytes)) {
				await wait()
				signal.throwIfAborted()
			}
			if (failure) throw failure
			if (!queue.length) break
			filling = false
			const chunk = queue.shift()!
			bytes -= chunk.length
			changed()
			yield chunk
		}
	} finally {
		// The caller owns cancellation of the upstream request. Release a blocked
		// producer immediately when playback closes, including an early consumer return.
		ended = true
		bytes = 0
		changed()
		signal.removeEventListener("abort", changed)
		void producer
	}
}
