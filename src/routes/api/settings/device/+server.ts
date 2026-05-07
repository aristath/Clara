import { json, type RequestEvent } from "@sveltejs/kit"
import { saveDeviceSettings } from "$lib/server/core/settings"
import { ensureSchedulerStarted } from "$lib/server/scheduling/scheduler"
import { validateDeviceSettings } from "$lib/server/core/settings-validation"

export async function POST({ request }: RequestEvent) {
	await ensureSchedulerStarted()
	const body = validateDeviceSettings(await request.json())
	await saveDeviceSettings(body)
	return json({ ok: true })
}
