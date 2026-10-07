import { readFile, stat } from "node:fs/promises"
import type { AudioTranscript } from "../audio/transcription"

const languageCodes: Record<string, string> = {
	chinese: "zh",
	english: "en",
	cantonese: "yue",
	arabic: "ar",
	german: "de",
	french: "fr",
	spanish: "es",
	portuguese: "pt",
	indonesian: "id",
	italian: "it",
	korean: "ko",
	russian: "ru",
	thai: "th",
	vietnamese: "vi",
	japanese: "ja",
	turkish: "tr",
	hindi: "hi",
	malay: "ms",
	dutch: "nl",
	swedish: "sv",
	danish: "da",
	finnish: "fi",
	polish: "pl",
	czech: "cs",
	filipino: "fil",
	persian: "fa",
	greek: "el",
	hungarian: "hu",
	macedonian: "mk",
	romanian: "ro",
}

export function recognitionLanguageCode(language: string | null): string | null {
	return language ? (languageCodes[language.toLowerCase()] ?? null) : null
}

export interface RecognitionOptions {
	language?: string
	context?: string
	max_new_tokens?: number
}

export interface RecognitionStatus {
	backend?: string
	streaming?: boolean
	resident?: boolean | null
	chunk_seconds?: number
	ok: boolean
	model: string
	device: string
	gpu: string
	languages: string[]
	models: { repo?: string; revision?: string }
	defaults: RecognitionOptions
}

function baseUrl(): string {
	return (process.env.ASR_BASE_URL ?? process.env.TTS_BASE_URL ?? "http://127.0.0.1:8893").replace(/\/$/, "")
}

async function jsonResponse(response: Response): Promise<unknown> {
	const reader = response.body?.getReader()
	if (!reader) throw new Error("Missing ASR response")
	const chunks: Uint8Array[] = []
	let size = 0
	try {
		for (;;) {
			const { value, done } = await reader.read()
			if (done) break
			size += value.byteLength
			if (size > 2 * 1024 * 1024) throw new Error("ASR response exceeds 2 MiB")
			chunks.push(value)
		}
	} finally {
		await reader.cancel()
	}
	if (!response.ok) {
		if (response.status === 409)
			throw new Error("Recognition is busy with another transcription. Wait before trying again.")
		throw new Error(`ASR backend HTTP ${response.status}`)
	}
	if (!response.headers.get("content-type")?.startsWith("application/json"))
		throw new Error("Unexpected ASR response format")
	return JSON.parse(Buffer.concat(chunks).toString("utf8"))
}

export async function recognitionStatus(signal?: AbortSignal): Promise<RecognitionStatus> {
	const response = await fetch(`${baseUrl()}/v1/asr`, {
		signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(10_000)]) : AbortSignal.timeout(10_000),
	})
	const value = (await jsonResponse(response)) as RecognitionStatus
	if (
		!value ||
		typeof value.ok !== "boolean" ||
		!Array.isArray(value.languages) ||
		typeof value.models?.revision !== "string"
	)
		throw new Error("Invalid ASR metadata")
	return value
}

/** One submission, no retries. Input is privately converted to mono 16 kHz WAV. */
export async function recognizeWav(
	path: string,
	options: RecognitionOptions = {},
	signal?: AbortSignal,
): Promise<AudioTranscript> {
	signal?.throwIfAborted()
	if ((await stat(path)).size > 64 * 1024 * 1024) throw new Error("Converted audio exceeds 64 MiB")
	const bytes = await readFile(path)
	if (bytes.length > 64 * 1024 * 1024) throw new Error("Converted audio exceeds 64 MiB")
	const response = await fetch(`${baseUrl()}/v1/audio/transcriptions`, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ audio: bytes.toString("base64"), ...options }),
		signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(900_000)]) : AbortSignal.timeout(900_000),
	})
	const value = (await jsonResponse(response)) as AudioTranscript
	if (
		!value ||
		typeof value.transcript !== "string" ||
		value.transcript.length > 250_000 ||
		!Number.isFinite(value.durationMs) ||
		value.durationMs <= 0 ||
		value.durationMs > 1_800_500 ||
		!["Qwen3-ASR-0.6B", "Qwen3-ASR-1.7B"].includes(value.transcriptionModel) ||
		!["complete", "no_speech"].includes(value.transcriptionStatus) ||
		(value.language !== null && typeof value.language !== "string") ||
		!Array.isArray(value.segments) ||
		value.segments.some(
			(s) =>
				!s ||
				typeof s.text !== "string" ||
				!Number.isFinite(s.startMs) ||
				!Number.isFinite(s.endMs) ||
				s.startMs < 0 ||
				s.endMs <= s.startMs ||
				s.endMs > value.durationMs,
		)
	)
		throw new Error("Invalid ASR transcript")
	return { ...value, language: recognitionLanguageCode(value.language) }
}
