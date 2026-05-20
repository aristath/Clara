import { building } from "$app/environment"
import { startAvatarExpressionController } from "$lib/server/avatar/controller"
import { startAutonomy } from "$lib/server/autonomy/service"
import { startActivityHeartbeat } from "$lib/server/observability/activity"
import { startTelegramBridge } from "$lib/server/integrations/telegram-bridge"
import { loadDeviceSettings } from "$lib/server/core/settings"
import { currentUserId, runWithUserContext, sanitizeUserId } from "$lib/server/core/users"
import { ensureSchedulerStarted } from "$lib/server/scheduling/scheduler"
import type { Handle } from "@sveltejs/kit"

if (!building) {
	void loadDeviceSettings()
		.then((settings) => startActivityHeartbeat(settings.activityHeartbeatMs))
		.catch((err: unknown) => {
			console.error("Failed to load activity heartbeat settings:", err instanceof Error ? err.message : String(err))
			startActivityHeartbeat()
		})
	startAvatarExpressionController()
	startAutonomy()
	startTelegramBridge()
	void ensureSchedulerStarted().catch((err: unknown) => {
		console.error("Failed to start scheduler:", err instanceof Error ? err.message : String(err))
	})
}

export const handle: Handle = async ({ event, resolve }) => {
	const requested = event.url.searchParams.get("user")
		|| event.request.headers.get("x-clara-user")
		|| event.cookies.get("clara_user")
	const userId = sanitizeUserId(requested || currentUserId())
	return runWithUserContext(userId, async () => {
		event.locals.userId = userId
		const cookieOptions = {
			path: "/",
			sameSite: "lax",
			secure: false,
			maxAge: 60 * 60 * 24 * 365,
		} as const
		event.cookies.set("clara_user", userId, cookieOptions)
		return resolve(event)
	})
}
