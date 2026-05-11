import { Mem0MemoryStore } from "./mem0"
import { normalizeMem0Config } from "./mem0/config"
import type { Settings } from "$lib/types/settings"
import type { MemoryStore } from "./store"

let cachedStore: MemoryStore | undefined
let cachedKey: string | undefined

/**
 * Returns a cached `MemoryStore`. The Mem0 backend holds two persistent
 * pgvector connections per store instance; before this cache, every caller
 * created a fresh store (and the previous workaround was to close those
 * connections after every operation, which thrashed). With the cache there
 * is one store per distinct config for the process lifetime.
 *
 * When the relevant config fingerprint changes (e.g. user edits settings),
 * the old store is orphaned rather than disposed — disposal would race with
 * any in-flight operation on the old instance. Settings changes are rare
 * and the orphaned store will be GC'd; its pg connections leak until then,
 * but that's bounded by the number of distinct configs seen, not the number
 * of memory operations.
 */
export function createMemoryStore(settings: Settings): MemoryStore {
	const key = memoryStoreCacheKey(settings)
	if (cachedStore && cachedKey === key) return cachedStore
	cachedStore = new Mem0MemoryStore(settings)
	cachedKey = key
	return cachedStore
}

function memoryStoreCacheKey(settings: Settings): string {
	const config = normalizeMem0Config(settings)
	return JSON.stringify({
		userId: config.userId,
		collectionName: config.collectionName,
		vectorStoreProvider: config.vectorStoreProvider,
		vectorStoreConfig: config.vectorStoreConfig,
		embedderProvider: config.embedderProvider,
		embeddingModel: config.embeddingModel,
		embeddingBaseUrl: config.embeddingBaseUrl,
		embeddingApiKey: config.embeddingApiKey,
		embeddingDims: config.embeddingDims,
		llmProvider: config.llmProvider,
		llmModel: config.llmModel,
		llmBaseUrl: config.llmBaseUrl,
		llmApiKey: config.llmApiKey,
		disableHistory: config.disableHistory,
		infer: config.infer,
		duplicateThreshold: config.duplicateThreshold,
	})
}

/** Test-only: clear the memory-store cache. */
export function __resetMemoryStoreCacheForTests(): void {
	cachedStore = undefined
	cachedKey = undefined
}
