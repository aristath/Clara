import { json, type RequestHandler } from "$lib/server/http-kit"
import { authorizeInspector, inspectorSessions } from "$lib/server/subconscious/inspector"

export const GET: RequestHandler = async (event) => {
	await authorizeInspector(event)
	return json(inspectorSessions(), { headers: { "Cache-Control": "no-store" } })
}
