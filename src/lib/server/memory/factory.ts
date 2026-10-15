import { Mem0MemoryStore } from "./mem0"
import { normalizeMem0Config } from "./mem0/config"
import { MarkdownMemoryStore } from "./markdown"
import { markdownMemoryEnabled } from "./markdown-config"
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
 * its connections without blocking the caller. This prevents connection leaks
 * while maintaining the caching benefit.
 */
export function createMemoryStore(settings: Settings): MemoryStore {
	const key = memoryStoreCacheKey(settings)
	if (cachedStore && cachedKey === key) return cachedStore

	const oldStore = cachedStore

	cachedStore = markdownMemoryEnabled(settings) ? new MarkdownMemoryStore(settings) : new Mem0MemoryStore(settings)
	cachedKey = key

	// Dispose old store asynchronously to avoid blocking the config-change path.
	// Capture the old instance by identity so the deferred callback cannot close
	// the newly cached store.
	if (oldStore) {
		setImmediate(() => {
			if (cachedStore === oldStore) return
			oldStore.dispose?.().catch(() => undefined)
		})
	}

	return cachedStore
}

function memoryStoreCacheKey(settings: Settings): string {
	const config = normalizeMem0Config(settings)
	return JSON.stringify({
		backend: settings.memoryStore?.backend ?? "mem0",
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
