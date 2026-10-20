import type { SpeechGenerationOptions } from "../tools/speech-parameters"

export interface SpeechInput extends SpeechGenerationOptions {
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
}

function baseUrl(): string {
	return (process.env.TTS_BASE_URL ?? "http://127.0.0.1:8893").replace(/\/$/, "")
}

export async function createSpeechClonePrompt(
	input: Pick<SpeechInput, "reference_audio" | "reference_text" | "x_vector_only_mode">,
	signal?: AbortSignal,
): Promise<Buffer> {
	const response = await fetch(`${baseUrl()}/v1/voice-clone-prompt`, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify(input),
		signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(600_000)]) : AbortSignal.timeout(600_000),
	})
	if (!response.ok)
		throw new Error(`Speech clone prompt HTTP ${response.status}: ${(await response.text()).slice(0, 500)}`)
	if (!response.headers.get("content-type")?.startsWith("application/json"))
		throw new Error("Unexpected clone prompt format")
	const reader = response.body?.getReader()
	if (!reader) throw new Error("Missing clone prompt")
	const chunks: Uint8Array[] = []
	let size = 0
	try {
		for (;;) {
			const { value, done } = await reader.read()
			if (done) break
			size += value.length
			if (size > 1024 * 1024) throw new Error("Clone prompt exceeds 1 MiB")
			chunks.push(value)
		}
	} finally {
		await reader.cancel()
	}
	return Buffer.concat(chunks)
}

export async function speechVoices(signal?: AbortSignal): Promise<unknown> {
	const response = await fetch(`${baseUrl()}/v1/voices`, {
		signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(10_000)]) : AbortSignal.timeout(10_000),
	})
	if (!response.ok) throw new Error(`Speech backend HTTP ${response.status}`)
	return response.json()
}

/** A single submission; never automatically retry an expensive generation. */
export async function generateSpeech(
	input: SpeechInput,
	signal?: AbortSignal,
): Promise<{ audio: Buffer; metadata: Record<string, unknown> }> {
	const timeout = Number(process.env.TTS_TIMEOUT_MS ?? 900_000)
	if (!Number.isInteger(timeout) || timeout < 1 || timeout > 900_000)
		throw new Error("TTS_TIMEOUT_MS must be an integer from 1 to 900000")
	const deadline = AbortSignal.timeout(timeout)
	const combined = signal ? AbortSignal.any([signal, deadline]) : deadline
	combined.throwIfAborted()
	const response = await fetch(`${baseUrl()}/v1/audio/speech`, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify(input),
		signal: combined,
	})
	if (!response.ok)
		throw new Error(`Speech backend HTTP ${response.status}: ${(await response.text()).slice(0, 500)}`)
	if (!response.headers.get("content-type")?.startsWith("audio/wav"))
		throw new Error("Speech backend returned an unexpected audio format")
	const reader = response.body?.getReader()
	if (!reader) throw new Error("Speech backend returned no audio")
	const chunks: Uint8Array[] = []
	let size = 0
	try {
		for (;;) {
			const { value, done } = await reader.read()
			if (done) break
			size += value.byteLength
			if (size > 32 * 1024 * 1024) throw new Error("Speech backend audio exceeds 32 MiB")
			chunks.push(value)
		}
	} finally {
		await reader.cancel()
	}
	const buffer = Buffer.concat(chunks)
	if (buffer.length < 44 || buffer.toString("ascii", 0, 4) !== "RIFF" || buffer.toString("ascii", 8, 12) !== "WAVE")
		throw new Error("Speech backend returned invalid WAV bytes")
	return {
		audio: buffer,
		metadata: JSON.parse(response.headers.get("x-tts-metadata") ?? "{}") as Record<string, unknown>,
	}
}
