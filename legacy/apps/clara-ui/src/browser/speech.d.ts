/** Generated speech stores words and delivery choices, never generated audio. */
export declare const SPEECH_RECIPE_MIME = "audio/vnd.clara.speech+json"
export declare const SPEECH_BUFFER_BYTES: number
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
export declare function isSpeechSettings(value: unknown): value is SpeechSettings
/** Bounded producer/consumer buffer. Refill after starvation; never skip PCM. */
export declare function bufferedPcm(
	source: AsyncIterable<Uint8Array>,
	signal: AbortSignal,
	bufferBytes?: number,
): AsyncGenerator<Uint8Array, void>
