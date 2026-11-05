import { assertMemoryCollection } from "../request"
import type { MemoryRecallPreview } from "@clara/shared"
import { normalizeContent } from "@clara/shared"
import { error, json, type RequestEvent } from "$lib/server/http-kit"
import { readJsonObjectBody } from "$lib/server/http"
import { loadSettings } from "$lib/server/core/settings"
import { lookupMessageMemories, recallDecisions } from "$lib/server/memory/recall"

/** Rank every memory and indicate how the current automatic-recall policy would select it. */
export async function POST({ request }: RequestEvent) {
	const body = await readJsonObjectBody(request)
	if (typeof body.text !== "string" || !body.text.trim()) error(400, "Enter a message to test")
	const role = body.role ?? "user"
	if (role !== "user" && role !== "assistant") error(400, "role must be user or assistant")
	const start = performance.now()
	const settings = await loadSettings()
	assertMemoryCollection(settings, request)
	const { matches, ...lookup } = await lookupMessageMemories(settings, {
		role,
		content: normalizeContent(body.text),
	})
	const elapsedMs = Math.round(performance.now() - start)
	const candidates = matches.map((hit) => ({
		id: hit.id,
		content: hit.content,
		title: hit.title,
		score: hit.relevance ?? null,
	}))
	const eligible = candidates.filter((_, index) => !(index >= lookup.limit))
	const decisions =
		lookup.status === "disabled" || lookup.status === "continuation"
			? []
			: recallDecisions(
					eligible.map((memory) => ({ memory, minScore: lookup.minScore })),
					new Set(),
				)
	return json({
		...lookup,
		elapsedMs,
		candidates: candidates.map((memory, index) => {
			const reason =
				lookup.status === "disabled"
					? "disabled"
					: lookup.status === "continuation"
						? "continuation"
						: index >= lookup.limit
							? "outside_limit"
							: decisions[index]
			return { ...memory, reason }
		}),
	} satisfies MemoryRecallPreview)
}
