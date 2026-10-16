import { normalizeMem0Config } from "./mem0/config"
import { MarkdownMemoryStore } from "./markdown"
import { requireMarkdownMemory } from "./markdown-config"
import type { Settings } from "$lib/types/settings"
import type { MemoryStore } from "./store"

let cachedStore: MemoryStore | undefined
let cachedKey: string | undefined

/** Cache the explicitly selected Markdown store; configuration changes replace the instance. */
export function createMemoryStore(settings: Settings): MemoryStore {
	requireMarkdownMemory(settings)
	const key = memoryStoreCacheKey(settings)
	if (cachedStore && cachedKey === key) return cachedStore

	const oldStore = cachedStore

	cachedStore = new MarkdownMemoryStore(settings)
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
		backend: settings.memoryStore?.backend,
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
