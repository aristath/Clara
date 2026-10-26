import { json, error, type RequestHandler } from "$lib/server/http-kit"
import { mediaGenerationJob, stopMediaGeneration } from "$lib/server/chat/media-generation"
export const GET: RequestHandler = ({ params }) => {
	try {
		return json(mediaGenerationJob(params.id), { headers: { "Cache-Control": "no-store" } })
	} catch {
		error(404, "Creation not found")
	}
}
export const DELETE: RequestHandler = async ({ params }) => {
	try {
		mediaGenerationJob(params.id)
	} catch {
		error(404, "Creation not found")
	}
	return json(await stopMediaGeneration(params.id))
}
