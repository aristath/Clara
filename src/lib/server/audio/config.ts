import { readFileSync } from "node:fs"
import { resolve } from "node:path"

export const audioConfigPath = resolve("data/audio.json")

interface AudioConfig {
	baseURL: string
	streamingBaseURLs: string[]
	model: string
	limits: {
		maxAudioBytes: number
		maxResponseBytes: number
		metadataTimeoutSeconds: number
		maxPendingAudioBytes: number
		streamIdleTimeoutSeconds: number
	}
}

export function audioConfig(): AudioConfig {
	const config = JSON.parse(readFileSync(audioConfigPath, "utf8")) as AudioConfig
	if (!config.baseURL || !config.model) throw new Error("Audio config requires baseURL and model")
	if (
		!Array.isArray(config.streamingBaseURLs) ||
		!config.streamingBaseURLs.length ||
		new Set(config.streamingBaseURLs).size !== config.streamingBaseURLs.length
	)
		throw new Error("Audio config requires distinct streamingBaseURLs for microphone instances")
	return config
}
