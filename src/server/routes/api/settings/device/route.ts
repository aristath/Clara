import { json, type RequestEvent } from "$lib/server/http-kit"
import { loadDeviceSettings, saveDeviceSettings } from "$lib/server/core/settings"
import { validateDeviceSettings } from "$lib/server/core/settings-validation"
import { readJsonBody } from "$lib/server/http"
import { configureActivityHeartbeat } from "$lib/server/observability/activity"
import { reloadAutonomyTimers } from "$lib/server/autonomy/service"
import { reconcileMcpPool } from "$lib/server/integrations/mcp-pool"
import { currentUserId } from "$lib/server/core/users"
import { requireVoiceChat } from "$lib/server/audio/voice-command"
import { configureVoiceListener } from "$lib/server/audio/voice-listener"

export async function POST({ request }: RequestEvent) {
	const body = validateDeviceSettings(await readJsonBody(request))
	const existing = loadDeviceSettings().wakeWord
	if (!body.wakeWord) body.wakeWord = existing
	else {
		const { userId: _owner, ...previous } = existing ?? {}
		if (existing?.userId && JSON.stringify(body.wakeWord) === JSON.stringify(previous)) body.wakeWord = existing
		else {
			if (body.wakeWord.sessionId) requireVoiceChat(body.wakeWord.sessionId)
			body.wakeWord.userId = currentUserId()
		}
	}
	saveDeviceSettings(body)
	await configureVoiceListener()
	reconcileMcpPool(body.mcpServers ?? [])
	configureActivityHeartbeat(body.activityHeartbeatMs)
	await reloadAutonomyTimers()
	return json({ ok: true })
}
