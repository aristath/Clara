import { json, type RequestHandler } from "$lib/server/http-kit"
import { authorizeInspector, inspectorResult } from "$lib/server/subconscious/inspector"

export const GET: RequestHandler = async (event) => {
	await authorizeInspector(event)
	return json(inspectorResult(event.params.id, event.params.resultId), { headers: { "Cache-Control": "no-store" } })
}
