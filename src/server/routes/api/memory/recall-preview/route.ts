import type { MemoryRecallPreview } from "@clara/shared"
import { normalizeContent } from "@clara/shared"
import { error, json, type RequestEvent } from "$lib/server/http-kit"
import { readJsonObjectBody } from "$lib/server/http"
import { loadSettings } from "$lib/server/core/settings"
import { lookupMessageMemories } from "$lib/server/memory/recall"

/** Show the same Songya-owned retrieval used by automatic recall. */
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
	const elapsedMs = Math.round(performance.now() - start)
	return json({
		...lookup,
		elapsedMs,
		candidates: matches.map((hit) => ({
			id: hit.id,
			content: hit.content,
			score: hit.score ?? null,
			reason: hit.reason ?? "semantic",
			origin_id: hit.origin_id,
			depth: hit.depth,
			path: hit.path,
		})),
	} satisfies MemoryRecallPreview)
}
