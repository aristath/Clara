import WebSocket from "ws"
import type { RecognitionOptions } from "./asr"
import { recognitionLanguageCode } from "./asr"
import type { AudioTranscript } from "../audio/transcription"

export interface RecognitionEvent {
	type: "partial" | "final"
	text: string
	language: string | null
	durationMs: number
	model: string
}

/** A bounded session. PCM starts flowing as it is captured, before recording ends. */
export function openRecognitionStream(
	options: RecognitionOptions = {},
	signal?: AbortSignal,
	onPartial?: (event: RecognitionEvent) => void,
) {
	const base = process.env.ASR_BASE_URL ?? process.env.TTS_BASE_URL ?? "http://127.0.0.1:8893"
	const url = new URL(`${base.replace(/\/$/, "")}/v1/asr/stream`)
	url.protocol = url.protocol === "https:" ? "wss:" : "ws:"
	const socket = new WebSocket(url, { maxPayload: 2 * 1024 * 1024, handshakeTimeout: 10_000 })
	let queued: Buffer[] = [],
		queuedBytes = 0,
		totalBytes = 0
	let model: string | undefined
	let ready = false,
		finishing = false,
		settled = false
	let resolve!: (event: RecognitionEvent) => void, reject!: (error: Error) => void
	const result = new Promise<RecognitionEvent>((yes, no) => {
		resolve = yes
		reject = no
	})
	// Callers may be recording for a while before awaiting the final result.
	void result.catch(() => undefined)
	const deadline = setTimeout(() => fail(new Error("Streaming transcription timed out")), 150_000)
	const abort = () => fail(new Error("Streaming transcription cancelled"))
	const cleanup = () => {
		clearTimeout(deadline)
		signal?.removeEventListener("abort", abort)
		queued = []
		queuedBytes = 0
	}
	function fail(error: Error) {
		if (settled) return
		settled = true
		cleanup()
		socket.terminate()
		reject(error)
	}
	function send(frame: Buffer) {
		if (socket.bufferedAmount > 8 * 32000) {
			fail(new Error("Streaming transcription cannot keep up with the microphone"))
			return
		}
		socket.send(frame, { binary: true }, (error) => {
			if (error) fail(new Error("Streaming transcription disconnected"))
		})
	}
	socket.on("open", () => socket.send(JSON.stringify({ ...options, chunk_seconds: 1.0 })))
	socket.on("message", (data, binary) => {
		try {
			if (binary) throw new Error("Unexpected ASR response")
			const bytes = Buffer.isBuffer(data) ? data : Array.isArray(data) ? Buffer.concat(data) : Buffer.from(data)
			const decoded: unknown = JSON.parse(bytes.toString("utf8"))
			if (!decoded || typeof decoded !== "object" || Array.isArray(decoded))
				throw new Error("Invalid ASR response")
			const event = decoded as Record<string, unknown>
			if (event.type === "ready") {
				if (
					ready ||
					typeof event.model !== "string" ||
					!["Qwen3-ASR-0.6B", "Qwen3-ASR-1.7B"].includes(event.model)
				)
					throw new Error("Invalid ASR readiness")
				model = event.model
				ready = true
				for (const frame of queued) send(frame)
				queued = []
				queuedBytes = 0
				if (finishing) socket.send('{"type":"finish"}')
				return
			}
			if (event.type === "error") throw new Error("Streaming recognition failed; the recording can be retried")
			if (
				!ready ||
				(event.type !== "partial" && event.type !== "final") ||
				typeof event.text !== "string" ||
				event.text.length > 250_000 ||
				typeof event.durationMs !== "number" ||
				!Number.isFinite(event.durationMs) ||
				event.durationMs <= 0 ||
				event.durationMs > 120_500 ||
				typeof event.model !== "string" ||
				event.model !== model ||
				(event.language !== null && typeof event.language !== "string")
			)
				throw new Error("Invalid ASR transcript")
			const transcript: RecognitionEvent = {
				type: event.type,
				text: event.text,
				language: event.language,
				durationMs: event.durationMs,
				model: event.model,
			}
			if (event.type === "partial") onPartial?.(transcript)
			else {
				if (!finishing) throw new Error("Unexpected ASR final transcript")
				settled = true
				cleanup()
				resolve(transcript)
				socket.close()
			}
		} catch (error) {
			fail(error instanceof Error ? error : new Error("Invalid ASR response"))
		}
	})
	socket.on("error", () => fail(new Error("Streaming recognition is unavailable or busy")))
	socket.on("close", () => {
		if (!settled) fail(new Error("Streaming recognition disconnected or busy"))
	})
	signal?.addEventListener("abort", abort, { once: true })
	if (signal?.aborted) abort()
	return {
		write(this: void, frame: Buffer) {
			if (settled || finishing) return
			if (!frame.length || frame.length % 2 || frame.length > 64000) {
				fail(new Error("Invalid microphone PCM"))
				return
			}
			totalBytes += frame.length
			if (totalBytes > 120 * 32000) {
				fail(new Error("Streaming recording exceeds 120 seconds"))
				return
			}
			if (ready) send(frame)
			else {
				queuedBytes += frame.length
				if (queuedBytes > 8 * 32000) {
					fail(new Error("Streaming recognition did not become ready in time"))
					return
				}
				queued.push(Buffer.from(frame))
			}
		},
		finish() {
			if (!finishing && !settled) {
				finishing = true
				if (ready) socket.send('{"type":"finish"}')
			}
			return result
		},
		cancel: abort,
		result,
	}
}

export function streamTranscript(event: RecognitionEvent): AudioTranscript {
	return {
		transcript: event.text.trim(),
		language: recognitionLanguageCode(event.language),
		durationMs: event.durationMs,
		transcriptionModel: event.model,
		transcriptionStatus: event.text.trim() ? "complete" : "no_speech",
		segments: event.text.trim() ? [{ startMs: 0, endMs: event.durationMs, text: event.text.trim() }] : [],
	}
}
