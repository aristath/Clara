import { json, type RequestEvent } from "@sveltejs/kit"
import { saveUserPreferences } from "$lib/server/core/settings"
import { ensureSchedulerStarted } from "$lib/server/scheduling/scheduler"
import { validateUserPreferences } from "$lib/server/core/settings-validation"

export async function POST({ request }: RequestEvent) {
	await ensureSchedulerStarted()
	const body = validateUserPreferences(await request.json())
	await saveUserPreferences(body)
	return json({ ok: true })
}
