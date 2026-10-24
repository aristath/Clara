import { error, json, type RequestHandler } from "$lib/server/http-kit"
import { currentQrPayload } from "$lib/server/mobile"
export const GET: RequestHandler = ({ locals }) => {
	const payload = currentQrPayload(locals.userId)
	if (!payload) error(503, "Remote web access is unavailable")
	return json({ payload }, { headers: { "Cache-Control": "no-store" } })
}
