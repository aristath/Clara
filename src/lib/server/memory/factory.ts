import { Mem0MemoryStore } from "./mem0"
import { normalizeMem0Config } from "./mem0/config"
import type { Settings } from "$lib/types/settings"
import type { MemoryStore } from "./store"

let cachedStore: MemoryStore | undefined
let cachedKey: string | undefined

/**
 * Returns a cached `MemoryStore`. The Mem0 backend holds persistent pgvector
 * connections per store instance. Caching prevents connection thrashing on
 * every memory operation, which is critical on resource-constrained devices.
 *
 * When the config changes, the old store is disposed asynchronously to release
 * its connections once in-flight operations complete. This prevents connection
 * leaks while maintaining the caching benefit.
 */
export function createMemoryStore(settings: Settings): MemoryStore {
	const key = memoryStoreCacheKey(settings)
	if (cachedStore && cachedKey === key) return cachedStore

	// Dispose old store asynchronously to avoid blocking in-flight operations
	if (cachedStore) {
		setImmediate(() => {
			cachedStore?.dispose?.().catch(() => undefined)
		})
	}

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
