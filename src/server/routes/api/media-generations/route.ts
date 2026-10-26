import { json, error, type RequestHandler } from "$lib/server/http-kit"
import { readJsonObjectBody } from "$lib/server/http"
import { mediaGenerationCatalog, mediaGenerationJobs, createMediaGeneration } from "$lib/server/chat/media-generation"
import type { MediaGenerationRequest } from "@clara/shared"
export const GET: RequestHandler = async ({ url }) =>
	json(url.searchParams.get("catalog") === "1" ? await mediaGenerationCatalog() : { jobs: mediaGenerationJobs() }, {
		headers: { "Cache-Control": "no-store" },
	})
export const POST: RequestHandler = async ({ request }) => {
	const body = await readJsonObjectBody(request)
	try {
		return json(await createMediaGeneration(body as unknown as MediaGenerationRequest), { status: 202 })
	} catch (cause) {
		error(400, cause instanceof Error ? cause.message : "Could not create media")
	}
}
