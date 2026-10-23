import { json, type RequestHandler, error } from "$lib/server/http-kit"
import { authorizeInspector, inspectorContext } from "$lib/server/subconscious/inspector"

export const GET: RequestHandler = async (event) => {
	await authorizeInspector(event)
	if (event.url.searchParams.has("source") && event.url.searchParams.get("source") !== "sent")
		error(400, "Only saved requests are available in the read-only inspector")
	return json(inspectorContext(event.params.id), { headers: { "Cache-Control": "no-store" } })
}
