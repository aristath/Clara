import { json, type RequestEvent } from "@sveltejs/kit"
import { saveDeviceSettings } from "$lib/server/core/settings"
import { ensureSchedulerStarted } from "$lib/server/scheduling/scheduler"
import { validateDeviceSettings } from "$lib/server/core/settings-validation"
import { readJsonBody } from "$lib/server/http"

export async function POST({ request }: RequestEvent) {
	await ensureSchedulerStarted()
	const body = validateDeviceSettings(await readJsonBody(request))
	await saveDeviceSettings(body)
	return json({ ok: true })
}
