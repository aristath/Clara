import { json, type RequestEvent } from "@sveltejs/kit"
import { clearAuthCookies } from "$lib/server/core/auth"

export async function POST({ cookies }: RequestEvent) {
	clearAuthCookies(cookies)
	return json({ ok: true })
}
