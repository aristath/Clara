import type { MemoryRecallPreview } from "@clara/shared"
import { normalizeContent } from "@clara/shared"
import { error, json, type RequestEvent } from "$lib/server/http-kit"
import { readJsonObjectBody } from "$lib/server/http"
import { loadSettings } from "$lib/server/core/settings"
import { lookupMessageMemories, recallDecision } from "$lib/server/memory/recall"

/** Rank every memory and indicate how the current automatic-recall policy would select it. */
export async function POST({ request }: RequestEvent) {
	const body = await readJsonObjectBody(request)
	if (typeof body.text !== "string" || !body.text.trim()) error(400, "Enter a message to test")
	const role = body.role ?? "user"
	if (role !== "user" && role !== "assistant") error(400, "role must be user or assistant")
	const start = performance.now()
	const { matches, ...lookup } = await lookupMessageMemories(await loadSettings(), {
		role,
		content: normalizeContent(body.text),
	})
	const seen = new Set<string>()
	return json({
		...lookup,
		elapsedMs: Math.round(performance.now() - start),
		candidates: matches.map((hit, index) => {
			const memory = { id: hit.id, content: hit.content, title: hit.title, score: hit.relevance ?? null }
			const reason =
				lookup.status === "disabled"
					? "disabled"
					: lookup.status === "continuation"
						? "continuation"
						: index >= lookup.limit
							? "outside_limit"
							: recallDecision(memory, lookup.minScore, seen)
			return { ...memory, reason }
		}),
	} satisfies MemoryRecallPreview)
}
