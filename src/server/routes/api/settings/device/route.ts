import { json, type RequestEvent } from "$lib/server/http-kit"
import { saveDeviceSettings } from "$lib/server/core/settings"
import { validateDeviceSettings } from "$lib/server/core/settings-validation"
import { readJsonBody } from "$lib/server/http"
import { configureActivityHeartbeat } from "$lib/server/observability/activity"
import { reloadAutonomyTimers } from "$lib/server/autonomy/service"
import { reconcileMcpPool } from "$lib/server/integrations/mcp-pool"

export async function POST({ request }: RequestEvent) {
	const body = validateDeviceSettings(await readJsonBody(request))
	saveDeviceSettings(body)
	reconcileMcpPool(body.mcpServers ?? [])
	configureActivityHeartbeat(body.activityHeartbeatMs)
	await reloadAutonomyTimers()
	return json({ ok: true })
}
