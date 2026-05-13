import { error, json, type RequestEvent } from "@sveltejs/kit"
import { ensureUserDir, loadProfiles, requireUserId } from "$lib/server/core/users"
import { readOptionalJsonObjectBody } from "$lib/server/http"

export async function POST({ request, cookies }: RequestEvent) {
	const body = await readOptionalJsonObjectBody(request)
	if (typeof body.userId !== "string") error(400, "userId is required")
	let userId: string
	try {
		userId = requireUserId(body.userId, "userId")
	} catch (err) {
		error(400, err instanceof Error ? err.message : "userId is required")
	}
	const profiles = await loadProfiles()
	if (!profiles.some((profile) => profile.id === userId)) error(404, "Unknown user")
	ensureUserDir(userId)
	const cookieOptions = {
		path: "/",
		sameSite: "lax",
		secure: false,
		maxAge: 60 * 60 * 24 * 365,
	} as const
	cookies.set("clara_user", userId, cookieOptions)
	return json({ ok: true, userId })
}
