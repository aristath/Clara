import { json, type RequestEvent } from "$lib/server/http-kit"
import { saveUserPreferences } from "$lib/server/core/settings"
import { validateUserPreferences } from "$lib/server/core/settings-validation"
import { readJsonBody } from "$lib/server/http"

export async function POST({ request }: RequestEvent) {
	const body = validateUserPreferences(await readJsonBody(request))
	await saveUserPreferences(body)
	return json({ ok: true })
}
