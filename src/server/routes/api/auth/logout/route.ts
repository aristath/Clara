import { logoutDevice } from "$lib/server/mobile/access"
import { json, type RequestEvent } from "$lib/server/http-kit"
import { clearAuthCookies } from "$lib/server/core/auth"

export function POST({ cookies }: RequestEvent) {
	logoutDevice(cookies)
	clearAuthCookies(cookies)
	return json({ ok: true })
}
