import { json, type RequestHandler } from "$lib/server/http-kit"
import { authorizeInspector, inspectorDetail } from "$lib/server/subconscious/inspector"

export const GET: RequestHandler = async (event) => {
	await authorizeInspector(event)
	return json(inspectorDetail(event.params.id), { headers: { "Cache-Control": "no-store" } })
}
