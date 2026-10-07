import { json, type RequestEvent } from "$lib/server/http-kit"
import { loadDeviceSettings, saveDeviceSettings } from "$lib/server/core/settings"
import { validateDeviceSettings } from "$lib/server/core/settings-validation"
import { readJsonBody } from "$lib/server/http"
import { configureActivityHeartbeat } from "$lib/server/observability/activity"
import { reloadAutonomyTimers } from "$lib/server/autonomy/service"
import { reconcileMcpPool } from "$lib/server/integrations/mcp-pool"
import { configureVoiceListener } from "$lib/server/audio/voice-listener"

export async function POST({ request }: RequestEvent) {
	const body = validateDeviceSettings(await readJsonBody(request))
	const existing = loadDeviceSettings().wakeWord
	// Device settings edit hardware and detector tuning; chat controls own routing.
	body.wakeWord = {
		...(existing ?? { enabled: false, sessionId: "", phrase: "Clara", threshold: 0.1 }),
		...(body.wakeWord ? { phrase: body.wakeWord.phrase, threshold: body.wakeWord.threshold } : {}),
	}
	saveDeviceSettings(body)
	await configureVoiceListener()
	reconcileMcpPool(body.mcpServers ?? [])
	configureActivityHeartbeat(body.activityHeartbeatMs)
	await reloadAutonomyTimers()
	return json({ ok: true })
}
