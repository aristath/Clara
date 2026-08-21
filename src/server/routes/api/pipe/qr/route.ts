import { json, type RequestHandler } from "$lib/server/http-kit"
import { currentQrPayload } from "$lib/server/edge"

/**
 * The pairing QR payload: `clara-pipe://v1?pk=...&port=...` — the box
 * identity + LAN endpoint. The web renders it as a QR; the app scans it.
 * The payload is not a secret (the PIN proves the user at pairing).
 */
export const GET: RequestHandler = () => {
	const payload = currentQrPayload()
	if (!payload) return json({ error: "pipe not running" }, { status: 503 })
	return json({ payload })
}
