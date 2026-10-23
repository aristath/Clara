import { json, type RequestHandler } from "$lib/server/http-kit"
import { authorizeInspector, inspectorJob } from "$lib/server/subconscious/inspector"

export const GET: RequestHandler = async (event) => {
	await authorizeInspector(event)
	return json(inspectorJob(event.params.id, event.params.jobId), { headers: { "Cache-Control": "no-store" } })
}
