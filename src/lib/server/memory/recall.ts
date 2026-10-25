import { memoryContextFromSettings, type Settings, type MemoryRecallPreview } from "@clara/shared"
import { recallText } from "../chat/related-memories"
import type { FileChatMessage } from "../chat/markdown"
import { isContinuation } from "../chat/continuation"
import { embeddingConfigFromSettings } from "../embeddings"
import { messageChunks, encodeMessageVectors, embedMessageChunks } from "../chat/message-embeddings"
import { createMemoryStore } from "./factory"
import { requireMarkdownMemory } from "./markdown-config"
import type { MemorySearchMatch } from "./store"

export type RecallSearch = (
	text: string,
	options: { limit: number; timeoutMs: number; requireSemantic: boolean },
) => Promise<MemorySearchMatch[]>
/** Shared by automatic recall and the read-only message tester. */
export async function lookupMessageMemories(
	settings: Settings,
	message: Pick<FileChatMessage, "role" | "content">,
	search?: RecallSearch,
) {
	const config = memoryContextFromSettings(settings)
	const policy = config[message.role]
	const text = recallText(message)
	const status: MemoryRecallPreview["status"] =
		!config.enabled || policy.limit === 0
			? "disabled"
			: !text
				? "no_text"
				: isContinuation(text)
					? "continuation"
					: "ready"
	let matches: MemorySearchMatch[] = []
	if (status === "ready") {
		requireMarkdownMemory(settings)
		const configEmbedding = embeddingConfigFromSettings(settings)
		const vectors = search
			? undefined
			: encodeMessageVectors(
					await embedMessageChunks(messageChunks(text), configEmbedding),
					configEmbedding.dimensions ?? 768,
				)
		matches = await (
			search ?? ((text, options) => createMemoryStore(settings).search(text, { ...options, vectors }))
		)(text, {
			limit: policy.limit,
			timeoutMs: config.timeoutMs,
			requireSemantic: true,
		})
	}
	return {
		status,
		text,
		role: message.role,
		enabled: config.enabled,
		...policy,
		timeoutMs: config.timeoutMs,
		matches: matches.slice(0, policy.limit),
	}
}

/** Latest qualifying occurrence wins; lower-ranked candidates never backfill a skipped one. */
export function recallDecision(
	memory: { id: string; content: string; score: number | null },
	minScore: number,
	seen: Set<string>,
) {
	if (typeof memory.score !== "number" || !Number.isFinite(memory.score)) return "no_score"
	if (memory.score < minScore) return "below_threshold"
	if (seen.has(memory.id)) return "duplicate"
	if (!memory.content.trim()) return "empty"
	seen.add(memory.id)
	return "included"
}
