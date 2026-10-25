import type { MemoryRecallPreview } from "@clara/shared"
import { normalizeContent } from "@clara/shared"
import { error, json, type RequestEvent } from "$lib/server/http-kit"
import { readJsonObjectBody } from "$lib/server/http"
import { loadSettings } from "$lib/server/core/settings"
import { lookupMessageMemories, recallDecision } from "$lib/server/memory/recall"

/** Reads the same candidates and policy as a new chat message; never saves a test conversation. */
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
		candidates: matches.map((hit) => {
			const memory = { id: hit.id, content: hit.content, title: hit.title, score: hit.relevance ?? null }
			return { ...memory, reason: recallDecision(memory, lookup.minScore, seen) }
		}),
	} satisfies MemoryRecallPreview)
}
