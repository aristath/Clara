import { memoryContextFromSettings } from "@clara/shared"
import { join } from "node:path"
import { error } from "../http-kit"
import { llmString } from "../llm/strings"
import type { Settings } from "$lib/types/settings"
import { userDataDir, sanitizeUserId, currentUserId } from "../core/users"
import { normalizeMem0Config } from "./mem0/config"
import { MarkdownMemoryEngine } from "./markdown-engine"
import { DEFAULT_EMBEDDING_BASE_URL } from "../embeddings"

export function markdownMemoryEnabled(settings: Settings): boolean {
	return settings.memoryStore?.backend === "markdown"
}

export function requireMarkdownMemory(settings: Settings): void {
	if (!markdownMemoryEnabled(settings)) error(503, llmString("memory.backend.unconfigured"))
}

/** Reuse the configured ordinary-memory scope and embedding service during the transition. */
export function markdownMemoryEngine(settings: Settings): MarkdownMemoryEngine {
	requireMarkdownMemory(settings)
	const config = normalizeMem0Config(settings)
	const root = markdownMemoryRoot(config)
	return new MarkdownMemoryEngine(
		root,
		{
			baseUrl: config.embeddingBaseUrl ?? DEFAULT_EMBEDDING_BASE_URL,
			model: config.embeddingModel,
			apiKey: config.embeddingApiKey,
			dimensions: config.embeddingDims,
			batchSize: 1,
			timeoutSeconds: Math.max(1, Math.ceil(memoryContextFromSettings(settings).timeoutMs / 1000)),
		},
		currentUserId,
	)
}

/** Resolve locations without creating directories or starting the engine. */
export function markdownMemoryRoot(config: { userId: string; collectionName: string }): string {
	if (config.userId !== sanitizeUserId(config.userId)) error(400, "Markdown memory scope must be a canonical user ID")
	if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(config.collectionName) || config.collectionName === "..")
		error(400, "Invalid Markdown memory collection name")
	return join(userDataDir(config.userId), "memories", config.collectionName)
}
