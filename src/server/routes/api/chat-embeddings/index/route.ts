import { json, error } from "$lib/server/http-kit"
import type { RequestHandler } from "$lib/server/http-kit"
import { indexRecentMessages } from "$lib/server/chat/search"
import { loadSettings } from "$lib/server/core/settings"
import { optionalBodyNumber, readOptionalJsonObjectBody } from "$lib/server/http"
import { errorMessage, errorStatus } from "@clara/shared"

export const POST: RequestHandler = async ({ request }) => {
	let limit = 500
	try {
		const body = await readOptionalJsonObjectBody(request)
		const requestedLimit = optionalBodyNumber(body.limit, "limit")
		if (requestedLimit !== undefined) limit = Math.max(1, Math.min(5000, Math.floor(requestedLimit)))
		const settings = await loadSettings()
		const result = await indexRecentMessages(settings, {
			limit,
			before: Date.now() + 1000,
		})
		return json({ ok: true, ...result })
	} catch (err: unknown) {
		if (errorStatus(err)) throw err
		const message = errorMessage(err, "Failed to index chat embeddings")
		console.error("Failed to index chat embeddings:", message)
		error(500, message)
	}
}
