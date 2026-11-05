import { isLegacyMemory } from "$lib/server/memory/active"
import { songyaLocation, songyaOwners, songyaQuery } from "$lib/server/memory/songya"
import { join } from "node:path"
import { llmString } from "$lib/server/llm/strings"
import { DEFAULT_EMBEDDING_BASE_URL, DEFAULT_EMBEDDING_DIMS } from "$lib/server/embeddings"
import { json } from "$lib/server/http-kit"
import { loadSettings } from "$lib/server/core/settings"
import { memoryScopeConfig } from "$lib/server/memory/config"
import { markdownMemoryRoot } from "$lib/server/memory/markdown-config"
import type { MemoryConfiguration } from "@clara/shared"

/** Settings inspection resolves defaults without initializing storage. */
export async function GET() {
	const settings = await loadSettings()
	if (!isLegacyMemory(settings)) {
		const location = songyaLocation(settings)
		const config = await songyaQuery<{ model: string; base_url: string; incomplete: boolean }>(
			settings,
			"configuration",
		)
		return json({
			engine: "songya",
			store: location.store,
			config: location.config ?? join(location.store, "config.json"),
			...config,
			owners: songyaOwners(),
		} satisfies MemoryConfiguration)
	}
	const config = memoryScopeConfig(settings)
	const defaults = memoryScopeConfig({ ...settings, memoryStore: undefined })
	return json({
		engine: "legacy",
		revisionPrompt: llmString("memory.revision.write"),
		reviewPrompt: llmString("memory.revision.review"),
		organizationPrompt: llmString("memory.organization.write"),
		collections: {
			normal: markdownMemoryRoot(config),
		},
		defaults: {
			scope: defaults.userId,
			collection: defaults.collectionName,
			embedding: {
				model: defaults.embeddingModel,
				baseUrl: defaults.embeddingBaseUrl ?? DEFAULT_EMBEDDING_BASE_URL,
				dimensions: defaults.embeddingDims ?? DEFAULT_EMBEDDING_DIMS,
			},
		},
	} satisfies MemoryConfiguration)
}
