import { error, json, type RequestEvent } from "$lib/server/http-kit"
import { loginWithPin, setAuthCookies } from "$lib/server/core/auth"
import { readJsonObjectBody } from "$lib/server/http"

export async function POST({ cookies, request }: RequestEvent) {
	const body = await readJsonObjectBody(request)
	if (typeof body.userId !== "string") error(400, "userId is required")

	try {
		const result = await loginWithPin(body.userId, body.pin)
		if (!result.ok) {
			const status = result.status === "locked" ? 423 : 401
			return json(
				{
					ok: false,
					status: result.status,
					remainingAttempts: result.remainingAttempts,
					lockedUntil: result.lockedUntil,
				},
				{ status },
			)
		}
		setAuthCookies(cookies, result.userId)
		return json({ ok: true, userId: result.userId })
	} catch (err) {
		error(400, err instanceof Error ? err.message : "Invalid login")
	}
}
