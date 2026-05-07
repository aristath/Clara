import { building } from "$app/environment"
import { startActivityHeartbeat } from "$lib/server/observability/activity"
import { startTelegramBridge } from "$lib/server/integrations/telegram-bridge"
import { currentUserId, runWithUserContext, sanitizeUserId } from "$lib/server/user-context"
import type { Handle } from "@sveltejs/kit"

if (!building) {
	startActivityHeartbeat()
	startTelegramBridge()
}

export const handle: Handle = async ({ event, resolve }) => {
	const requested = event.url.searchParams.get("user")
		|| event.request.headers.get("x-assistant-user")
		|| event.cookies.get("assistant_user")
	const userId = sanitizeUserId(requested || currentUserId())
	return runWithUserContext(userId, async () => {
		event.locals.userId = userId
		event.cookies.set("assistant_user", userId, {
			path: "/",
			sameSite: "lax",
			secure: false,
			maxAge: 60 * 60 * 24 * 365,
		})
		return resolve(event)
	})
}
