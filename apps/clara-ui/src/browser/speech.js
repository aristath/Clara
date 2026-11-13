/** Generated speech stores words and delivery choices, never generated audio. */
export const SPEECH_RECIPE_MIME = "audio/vnd.clara.speech+json"
export const SPEECH_BUFFER_BYTES = 24000 * 2 * 1.5
export function isSpeechSettings(value) {
	if (!value || typeof value !== "object" || Array.isArray(value)) return false
	const settings = value
	return typeof settings.language === "string" && ["custom", "design", "clone"].includes(String(settings.mode))
}
/** Bounded producer/consumer buffer. Refill after starvation; never skip PCM. */
export async function* bufferedPcm(source, signal, bufferBytes = SPEECH_BUFFER_BYTES) {
	const queue = []
	let bytes = 0
	let ended = false
	let failure
	let wake
	const changed = () => wake?.()
	const wait = () =>
		new Promise((resolve) => {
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
			const chunk = queue.shift()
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
