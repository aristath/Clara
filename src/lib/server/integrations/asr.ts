import { audioRequest } from "../audio/engine"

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

export function recognitionStatus(signal?: AbortSignal): Promise<RecognitionStatus> {
	return audioRequest("recognition-status", {}, signal)
}
