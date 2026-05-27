import { json, type RequestEvent } from "$lib/server/http-kit"
import { clearAuthCookies } from "$lib/server/core/auth"

export async function POST({ cookies }: RequestEvent) {
	clearAuthCookies(cookies)
	return json({ ok: true })
}
