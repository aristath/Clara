import { error, json, type RequestEvent } from "@sveltejs/kit"
import { ensureUserDir, loadProfiles, sanitizeUserId } from "$lib/server/user-context"

export async function POST({ request, cookies }: RequestEvent) {
	const body = await request.json().catch(() => ({})) as Record<string, unknown>
	const userId = sanitizeUserId(String(body.userId ?? ""))
	const profiles = await loadProfiles()
	if (!profiles.some((profile) => profile.id === userId)) error(404, "Unknown user")
	ensureUserDir(userId)
	cookies.set("assistant_user", userId, {
		path: "/",
		sameSite: "lax",
		secure: false,
		maxAge: 60 * 60 * 24 * 365,
	})
	return json({ ok: true, userId })
}
