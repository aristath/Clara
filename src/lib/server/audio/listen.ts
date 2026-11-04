import { captureAudio } from "./capture"
import type { RecognitionOptions } from "../integrations/asr"

/** Explicit capture and recognition proceed concurrently; failed ASR retains the asset. */
export function listenToSpeech(
	seconds: number,
	device?: string,
	options: RecognitionOptions = {},
	signal?: AbortSignal,
) {
	return captureAudio(seconds, device, signal, options)
}
