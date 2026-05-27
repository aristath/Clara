import { json, type RequestEvent } from "$lib/server/http-kit"
import { authenticatedUserIdFromCookies } from "$lib/server/core/auth"
import { loadProfiles } from "$lib/server/core/users"
import type { AuthStatus } from "$lib/types/user"

export async function GET({ cookies }: RequestEvent) {
	const activeUserId = await authenticatedUserIdFromCookies(cookies)
	const response: AuthStatus = {
		authenticated: Boolean(activeUserId),
		activeUserId,
		users: await loadProfiles(),
	}
	return json(response)
}
