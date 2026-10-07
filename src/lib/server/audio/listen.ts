import { recordAudioAsset } from "../integrations/audio-input"
import { openRecognitionStream, streamTranscript } from "../integrations/asr-stream"
import type { RecognitionOptions } from "../integrations/asr"

/** Explicit capture and recognition proceed concurrently. Preserve captured audio on ASR failure. */
export async function listenToSpeech(
	seconds: number,
	device?: string,
	options: RecognitionOptions = {},
	signal?: AbortSignal,
) {
	const stream = openRecognitionStream(options, signal)
	try {
		const recording = await recordAudioAsset(seconds, device, signal, (pcm) => stream.write(pcm))
		try {
			return { ...recording, transcript: streamTranscript(await stream.finish()), error: null }
		} catch (error) {
			return {
				...recording,
				transcript: null,
				error: error instanceof Error ? error.message : "Recognition failed",
			}
		}
	} finally {
		stream.cancel()
	}
}
