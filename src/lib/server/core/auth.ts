import type { Cookies } from "$lib/server/http-kit"
import { authCall } from "./auth-engine"

export const USER_COOKIE_NAME = "clara_user"

/** The remaining Node consumer asks the application owner; it opens no auth store. */
export function authenticatedUserIdFromCookies(cookies: Cookies, now = Date.now()): Promise<string | null> {
	try {
		const header = ["clara_auth", "clara_user", "__Host-clara_device"]
			.flatMap((name) => {
				const value = cookies.get(name)
				return value ? [`${name}=${encodeURIComponent(value)}`] : []
			})
			.join("; ")
		return Promise.resolve(authCall<string>("browserUser", { cookie: header, at: now }) || null)
	} catch {
		return Promise.resolve(null)
	}
}
