import { firstNonEmpty } from "@clara/shared"
import { SHARED_MEMORY_USER_ID } from "../core/paths"
import { DEFAULT_EMBEDDING_BASE_URL, DEFAULT_EMBEDDING_DIMS, DEFAULT_EMBEDDING_MODEL } from "../embeddings"
import type { Settings } from "$lib/types/settings"

const env = process.env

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

function intFromEnv(value: string | undefined): number | undefined {
	if (!value) return undefined
	const parsed = Number(value)
	return Number.isFinite(parsed) ? Math.floor(parsed) : undefined
}

/** Resolve the memory scope, collection, embedding settings and duplicate threshold. */
export function memoryScopeConfig(settings: Settings): MemoryScopeConfig {
	const raw = settings.memoryStore?.mem0 ?? {}
	const duplicateThreshold = raw.duplicateThreshold
	return {
		userId: firstNonEmpty(raw.userId, env.MEM0_USER_ID) ?? SHARED_MEMORY_USER_ID,
		collectionName: firstNonEmpty(raw.collectionName, env.MEM0_COLLECTION) ?? DEFAULT_COLLECTION,
		embeddingModel: firstNonEmpty(raw.embeddingModel, env.MEM0_EMBEDDING_MODEL) ?? DEFAULT_EMBEDDING_MODEL,
		embeddingBaseUrl:
			firstNonEmpty(raw.embeddingBaseUrl, env.MEM0_EMBEDDING_BASE_URL) ?? DEFAULT_EMBEDDING_BASE_URL,
		embeddingApiKey: firstNonEmpty(raw.embeddingApiKey, env.MEM0_EMBEDDING_API_KEY, env.OPENAI_API_KEY) ?? "local",
		embeddingDims: raw.embeddingDims ?? intFromEnv(env.MEM0_EMBEDDING_DIMS) ?? DEFAULT_EMBEDDING_DIMS,
		duplicateThreshold:
			typeof duplicateThreshold === "number" && Number.isFinite(duplicateThreshold)
				? Math.max(0, Math.min(1, duplicateThreshold))
				: 0.96,
	}
}
