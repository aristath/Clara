import { logoutDevice } from "$lib/server/mobile/access"
import { json, type RequestEvent } from "$lib/server/http-kit"
import { clearAuthCookies } from "$lib/server/core/auth"
import { removeBrowserPushOnLogout } from "$lib/server/notifications/push"

export function POST({ cookies, locals }: RequestEvent) {
	try {
		removeBrowserPushOnLogout(locals.userId, cookies)
	} catch {
		console.warn("Push subscription cleanup deferred; signed-out browser workers cannot display notifications.")
	}
	logoutDevice(cookies)
	clearAuthCookies(cookies)
	return json({ ok: true })
}
