import { json, type RequestHandler } from "$lib/server/http-kit"
import { currentQrPayload } from "$lib/server/edge"

/**
 * The pairing QR payload (QR pairing, M4): `clara-pipe://v3?pk=...&host=...
 * &port=...&onion=...&token=...&exp=...` — the box identity, the LAN hint,
 * the Tor onion (the global door the app dials), and a one-time pairing
 * token minted for the CURRENT web session's user.
 *
 * The screen is only reachable when already authenticated as that user, so
 * scanning the QR is the entire pairing interaction: the phone presents the
 * token on `auth` and is paired to the bound user — no PIN, no manual entry.
 * Each call mints a fresh token (single-use, 5-min TTL); a refresh renders a
 * new code.
 */
export const GET: RequestHandler = (event) => {
	const userId = event.locals.userId
	const payload = currentQrPayload(userId)
	if (!payload) return json({ error: "pipe not running" }, { status: 503 })
	return json({ payload })
}
