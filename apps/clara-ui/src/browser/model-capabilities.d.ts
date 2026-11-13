export interface ModelCapabilities {
	multimodal: boolean
	tools: boolean
	reasoning: boolean
	contextWindow: number | null
	defaultTemperature: number | null
	notes?: string
}
