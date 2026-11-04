import { audioRequest } from "../audio/engine"
import { nativeSpeech } from "../audio/speech-stream"
import type { SpeechInput } from "@clara/shared/speech"
export type { SpeechInput } from "@clara/shared/speech"

export async function createSpeechClonePrompt(
	input: Pick<SpeechInput, "reference_audio" | "reference_text" | "x_vector_only_mode">,
	signal?: AbortSignal,
): Promise<Buffer> {
	return Buffer.from(await audioRequest<string>("clone-prompt", { input }, signal), "base64")
}
export function speechVoices(signal?: AbortSignal): Promise<unknown> {
	return audioRequest("speech-voices", {}, signal)
}
export function speechAudio(input: SpeechInput, signal?: AbortSignal): AsyncGenerator<Buffer, Record<string, unknown>> {
	return nativeSpeech(input, signal)
}
export function prepareSpeech(input: SpeechInput, signal?: AbortSignal): Promise<SpeechInput> {
	return audioRequest("prepare-speech", { input }, signal)
}
