import { isLegacyMemory } from "./active"
import { memoryScopeConfig } from "./config"
import { MarkdownMemoryStore } from "./markdown"
import type { Settings } from "$lib/types/settings"
import type { MemoryStore } from "./store"

let cachedStore: MemoryStore | undefined
let cachedKey: string | undefined

/** Cache the Markdown store; configuration changes replace the instance. */
export function createMemoryStore(settings: Settings): MemoryStore {
	if (!isLegacyMemory(settings)) throw new Error("The legacy memory engine is disabled")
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
	const config = memoryScopeConfig(settings)
	return JSON.stringify({
		userId: config.userId,
		collectionName: config.collectionName,
		embeddingModel: config.embeddingModel,
		embeddingBaseUrl: config.embeddingBaseUrl,
		embeddingApiKey: config.embeddingApiKey,
		embeddingDims: config.embeddingDims,
		duplicateThreshold: config.duplicateThreshold,
		llmBaseUrl: settings.llmBaseUrl,
	})
}

/** Test-only: clear the memory-store cache. */
export function __resetMemoryStoreCacheForTests(): void {
	cachedStore = undefined
	cachedKey = undefined
}
