export interface MediaGenerationSelection {
	id: string
	strength?: number
}
export interface MediaGenerationChoice {
	id: string
	name: string
	description?: string
	tags?: string[]
	strength: number
}
export type MediaGenerationValue = string | number | boolean | string[] | MediaGenerationSelection[]
export type MediaGenerationKind = "image" | "video"
export interface MediaGenerationField {
	key: string
	label: string
	type: "string" | "number" | "integer" | "boolean" | "array"
	min?: number
	max?: number
	step?: number
	options?: string[]
	optionLabels?: Record<string, string>
	choices?: MediaGenerationChoice[]
	description?: string
}
export interface MediaGenerationModel {
	id: string
	name: string
	kind: MediaGenerationKind
	defaults: Record<string, MediaGenerationValue>
	fields: MediaGenerationField[]
	references: {
		images: number
		videos: number
		audios: number
		total: number
		startFrame?: boolean
		endFrame?: boolean
	}
	available: boolean | null
}
export interface MediaGenerationCatalog {
	models: MediaGenerationModel[]
	defaults: Record<MediaGenerationKind, string>
	identities: string[]
	warnings: string[]
}
export interface MediaGenerationRequest {
	requestId: string
	kind: MediaGenerationKind
	model: string
	prompt: string
	parameters: Record<string, unknown>
	identities?: string[]
	references?: { images?: string[]; videos?: string[]; audios?: string[]; startFrame?: string; endFrame?: string }
	nsfw?: boolean
}
export interface MediaGenerationJob {
	id: string
	kind: MediaGenerationKind
	model: string
	prompt: string
	status: "queued" | "running" | "pending" | "succeeded" | "failed" | "cancelled" | "unknown"
	createdAt: number
	updatedAt: number
	assetIds: string[]
	error: string | null
}
