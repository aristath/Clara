import { json, error } from "@sveltejs/kit"
import type { RequestHandler } from "./$types"
import { indexRecentMessages } from "$lib/server/chat/search"
import { loadSettings } from "$lib/server/core/settings"
import { errorMessage } from "$lib/errors"

export const POST: RequestHandler = async ({ request }) => {
	let limit = 500
	try {
		const body = await request.json().catch(() => ({})) as { limit?: unknown }
		if (typeof body.limit === "number") limit = Math.max(1, Math.min(5000, Math.floor(body.limit)))
		const settings = await loadSettings()
		const result = await indexRecentMessages(settings, {
			limit,
			before: Date.now() + 1000,
		})
		return json({ ok: true, ...result })
	} catch (err: unknown) {
		const message = errorMessage(err, "Failed to index chat embeddings")
		console.error("Failed to index chat embeddings:", message)
		error(500, message)
	}
}
