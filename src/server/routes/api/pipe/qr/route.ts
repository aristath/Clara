import { json, type RequestHandler } from "$lib/server/http-kit"
import { currentQrPayload } from "$lib/server/edge"

/**
 * The pairing QR payload carries the box identity, its Cloudflare WebSocket
 * transport, and a one-time token minted for the CURRENT web session's user.
 */
export const GET: RequestHandler = (event) => {
	const userId = event.locals.userId
	const payload = currentQrPayload(userId)
	if (!payload) return json({ error: "pipe not running" }, { status: 503 })
	return json({ payload })
}
