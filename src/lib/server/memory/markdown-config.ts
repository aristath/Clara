import { join } from "node:path"
import { error } from "../http-kit"
import { llmString } from "../llm/strings"
import type { Settings } from "$lib/types/settings"
import { userDataDir, sanitizeUserId } from "../core/users"
import { normalizeMem0Config } from "./mem0/config"
import { MarkdownMemoryEngine } from "./markdown-engine"
import { DEFAULT_EMBEDDING_BASE_URL } from "../embeddings"

export type MemoryCollection = "normal" | "legacy"

export function markdownMemoryEnabled(settings: Settings): boolean {
	return settings.memoryStore?.backend === "markdown"
}

export function requireMarkdownMemory(settings: Settings): void {
	if (!markdownMemoryEnabled(settings)) error(503, llmString("memory.backend.unconfigured"))
}

/** Reuse the configured ordinary-memory scope and embedding service during the transition. */
export function markdownMemoryEngine(
	settings: Settings,
	collection: MemoryCollection = "normal",
): MarkdownMemoryEngine {
	requireMarkdownMemory(settings)
	const config = normalizeMem0Config(settings)
	const root = markdownMemoryRoot(config, collection)
	return new MarkdownMemoryEngine(root, {
		baseUrl: config.embeddingBaseUrl ?? DEFAULT_EMBEDDING_BASE_URL,
		model: config.embeddingModel,
		apiKey: config.embeddingApiKey,
		dimensions: config.embeddingDims,
		batchSize: 1,
	})
}

/** Resolve locations without creating directories or starting the engine. */
export function markdownMemoryRoot(
	config: { userId: string; collectionName: string },
	collection: MemoryCollection,
): string {
	if (config.userId !== sanitizeUserId(config.userId)) error(400, "Markdown memory scope must be a canonical user ID")
	if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(config.collectionName) || config.collectionName === "..")
		error(400, "Invalid Markdown memory collection name")
	return collection === "legacy"
		? join(userDataDir(), "legacy", "memory-engine")
		: join(userDataDir(config.userId), "memories", config.collectionName)
}
