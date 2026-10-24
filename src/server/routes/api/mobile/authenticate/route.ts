import { readJsonObjectBody } from "$lib/server/http"
import { json, type RequestHandler } from "$lib/server/http-kit"
import { finishDeviceAuthentication } from "$lib/server/mobile/access"

export const POST: RequestHandler = async ({ request }) =>
	json(finishDeviceAuthentication(await readJsonObjectBody(request)), { headers: { "Cache-Control": "no-store" } })
