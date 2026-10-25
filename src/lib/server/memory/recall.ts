import { memoryContextFromSettings, type Settings, type MemoryRecallPreview } from "@clara/shared"
import { recallText } from "../chat/related-memories"
import type { FileChatMessage } from "../chat/markdown"
import { isContinuation } from "../chat/continuation"
import { embeddingConfigFromSettings } from "../embeddings"
import { messageChunks, encodeMessageVectors, embedMessageChunks } from "../chat/message-embeddings"
import { markdownMemoryEngine, requireMarkdownMemory } from "./markdown-config"
import { memoryText } from "./records"
import type { MemorySearchMatch } from "./store"

/** The tester ranks the whole catalogue; automatic recall uses its own bounded batch. */
export async function lookupMessageMemories(settings: Settings, message: Pick<FileChatMessage, "role" | "content">) {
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
	if (text) {
		requireMarkdownMemory(settings)
		const configEmbedding = embeddingConfigFromSettings(settings)
		const vectors = encodeMessageVectors(
			await embedMessageChunks(messageChunks(text), configEmbedding),
			configEmbedding.dimensions ?? 768,
		)
		const result = await markdownMemoryEngine(settings).run(
			"search-many",
			{
				queries: [{ text, vectors, mode: "semantic", limit: Number.MAX_SAFE_INTEGER }],
			},
			{ timeoutMs: config.timeoutMs },
		)
		const ranked = result.results[0]
		if (ranked.mode !== "semantic" || ranked.degraded?.length) throw new Error("Semantic memory recall unavailable")
		const docs = new Map(result.documents.map((doc) => [doc.record.id, doc]))
		matches = ranked.items
			.flatMap((hit) => {
				const doc = docs.get(hit.id)
				return doc
					? [
							{
								id: doc.record.id,
								content: memoryText(doc.record),
								title: doc.record.title,
								relevance: hit.score ?? 0,
								similarity: hit.score ?? 0,
							},
						]
					: []
			})
			.sort(
				(a, b) =>
					(b.relevance ?? -Infinity) - (a.relevance ?? -Infinity) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
			)
	}
	return {
		status,
		text,
		role: message.role,
		enabled: config.enabled,
		...policy,
		timeoutMs: config.timeoutMs,
		matches,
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
