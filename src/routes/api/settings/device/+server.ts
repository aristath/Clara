import { json, type RequestEvent } from "@sveltejs/kit"
import { saveDeviceSettings } from "$lib/server/core/settings"
import { ensureSchedulerStarted } from "$lib/server/scheduling/scheduler"
import { validateDeviceSettings } from "$lib/server/core/settings-validation"
import { readJsonBody } from "$lib/server/http"
import { configureActivityHeartbeat } from "$lib/server/observability/activity"

export async function POST({ request }: RequestEvent) {
	await ensureSchedulerStarted()
	const body = validateDeviceSettings(await readJsonBody(request))
	await saveDeviceSettings(body)
	configureActivityHeartbeat(body.activityHeartbeatMs)
	return json({ ok: true })
}
