import { firstNonEmpty } from "@clara/shared"
import { SHARED_MEMORY_USER_ID } from "../core/paths"
import { DEFAULT_EMBEDDING_BASE_URL, DEFAULT_EMBEDDING_DIMS, DEFAULT_EMBEDDING_MODEL } from "../embeddings"
import type { Settings } from "$lib/types/settings"

const DEFAULT_COLLECTION = "clara_memories"

export interface MemoryScopeConfig {
	userId: string
	collectionName: string
	embeddingModel: string
	embeddingBaseUrl?: string
	embeddingApiKey?: string
	embeddingDims?: number
	duplicateThreshold: number
}

/** Resolve the memory scope, collection, embedding settings and duplicate threshold. */
export function memoryScopeConfig(settings: Settings): MemoryScopeConfig {
	const raw = settings.memoryStore ?? {}
	const duplicateThreshold = raw.duplicateThreshold
	return {
		userId: firstNonEmpty(raw.userId) ?? SHARED_MEMORY_USER_ID,
		collectionName: firstNonEmpty(raw.collectionName) ?? DEFAULT_COLLECTION,
		embeddingModel: firstNonEmpty(raw.embeddingModel) ?? DEFAULT_EMBEDDING_MODEL,
		embeddingBaseUrl: firstNonEmpty(raw.embeddingBaseUrl) ?? DEFAULT_EMBEDDING_BASE_URL,
		embeddingApiKey: firstNonEmpty(raw.embeddingApiKey) ?? "local",
		embeddingDims: raw.embeddingDims ?? DEFAULT_EMBEDDING_DIMS,
		duplicateThreshold:
			typeof duplicateThreshold === "number" && Number.isFinite(duplicateThreshold)
				? Math.max(0, Math.min(1, duplicateThreshold))
				: 0.96,
	}
}
