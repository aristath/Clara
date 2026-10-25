import { llmString } from "$lib/server/llm/strings"
import { DEFAULT_EMBEDDING_BASE_URL, DEFAULT_EMBEDDING_DIMS } from "$lib/server/embeddings"
import { json } from "$lib/server/http-kit"
import { loadSettings } from "$lib/server/core/settings"
import { normalizeMem0Config } from "$lib/server/memory/mem0/config"
import { markdownMemoryRoot } from "$lib/server/memory/markdown-config"
import type { MemoryConfiguration } from "@clara/shared"

/** Settings inspection must work before backend selection and must not initialize storage. */
export async function GET() {
	const settings = await loadSettings()
	const config = normalizeMem0Config(settings)
	const defaults = normalizeMem0Config({ ...settings, memoryStore: undefined })
	return json({
		splittingPrompt: llmString("memory.splitting"),
		consolidationPrompt: llmString("memory.consolidation.judge"),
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
