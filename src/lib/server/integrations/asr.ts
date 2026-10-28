import { audioConfig } from "../audio/config"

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

async function jsonResponse(response: Response, maxBytes: number): Promise<unknown> {
	const reader = response.body?.getReader()
	if (!reader) throw new Error("Missing ASR response")
	const chunks: Uint8Array[] = []
	let size = 0
	try {
		for (;;) {
			const { value, done } = await reader.read()
			if (done) break
			size += value.byteLength
			if (size > maxBytes) throw new Error("ASR response exceeds configured byte limit")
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
	const config = audioConfig()
	const response = await fetch(`${config.baseURL.replace(/\/$/, "")}/v1/asr`, {
		signal: signal
			? AbortSignal.any([signal, AbortSignal.timeout(config.limits.metadataTimeoutSeconds * 1000)])
			: AbortSignal.timeout(config.limits.metadataTimeoutSeconds * 1000),
	})
	const value = (await jsonResponse(response, config.limits.maxResponseBytes)) as RecognitionStatus
	if (
		!value ||
		typeof value.ok !== "boolean" ||
		!Array.isArray(value.languages) ||
		typeof value.models?.revision !== "string"
	)
		throw new Error("Invalid ASR metadata")
	if (value.models.repo !== config.model)
		throw new Error(`Configured model ${config.model} is not loaded; restart ASR`)
	return value
}
