import { building } from "$app/environment"
import { startAvatarExpressionController } from "$lib/server/avatar/controller"
import { startAutonomy } from "$lib/server/autonomy/service"
import { startActivityHeartbeat } from "$lib/server/observability/activity"
import { startTelegramBridge } from "$lib/server/integrations/telegram-bridge"
import { authenticatedUserIdFromCookies, USER_COOKIE_NAME } from "$lib/server/core/auth"
import { isServiceRequestAuthenticated, resolveRequestUserId } from "$lib/server/core/service-auth"
import { loadDeviceSettings } from "$lib/server/core/settings"
import { currentUserId, runWithUserContext } from "$lib/server/core/users"
import { ensureSchedulerStarted } from "$lib/server/scheduling/scheduler"
import { error, type Handle } from "@sveltejs/kit"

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
	const authenticatedUserId = await authenticatedUserIdFromCookies(event.cookies)
	const needsApiAuth = event.url.pathname.startsWith("/api/") && !isPublicApiRoute(event.url.pathname)
	const serviceAuthenticated = needsApiAuth && isServiceRequestAuthenticated(event.request)
	if (needsApiAuth && !authenticatedUserId && !serviceAuthenticated) {
		error(401, "Login required")
	}
	const userId = resolveRequestUserId({
		authenticatedUserId,
		fallbackUserId: currentUserId(),
		request: event.request,
		serviceAuthenticated,
	})
	return runWithUserContext(userId, async () => {
		event.locals.userId = userId
		if (authenticatedUserId) {
			event.cookies.set(USER_COOKIE_NAME, userId, {
				path: "/",
				sameSite: "lax",
				secure: false,
				httpOnly: true,
				maxAge: 60 * 60 * 24 * 365,
			})
		}
		return resolve(event)
	})
}

function isPublicApiRoute(pathname: string): boolean {
	return pathname === "/api/auth/status"
		|| pathname === "/api/auth/login"
		|| pathname === "/api/auth/logout"
		|| pathname === "/api/users/active"
}
