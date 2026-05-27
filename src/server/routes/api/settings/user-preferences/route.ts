import { json, type RequestEvent } from "$lib/server/http-kit"
import { saveUserPreferences } from "$lib/server/core/settings"
import { ensureSchedulerStarted } from "$lib/server/scheduling/scheduler"
import { validateUserPreferences } from "$lib/server/core/settings-validation"
import { readJsonBody } from "$lib/server/http"

export async function POST({ request }: RequestEvent) {
	await ensureSchedulerStarted()
	const body = validateUserPreferences(await readJsonBody(request))
	await saveUserPreferences(body)
	return json({ ok: true })
}
