import { error, json, type RequestEvent } from "$lib/server/http-kit"
import { loadDeviceSettings, saveDeviceSettings } from "$lib/server/core/settings"
import { DeviceSettingsPublishedError } from "$lib/server/core/device-settings"
import { validateDeviceSettings } from "$lib/server/core/settings-validation"
import { readJsonBody } from "$lib/server/http"
import { configureActivityHeartbeat } from "$lib/server/observability/activity"
import { reloadAutonomyTimers } from "$lib/server/autonomy/service"
import { reconcileMcpPool } from "$lib/server/integrations/mcp-pool"
import { configureVoiceListener } from "$lib/server/audio/voice-listener"
import { applyBreathingVolume } from "$lib/server/integrations/breathing-output"
import { applySpeechVolume } from "$lib/server/integrations/audio-output"
import { configureDefaultBreathing } from "$lib/server/integrations/breathing"

export async function POST({ request }: RequestEvent) {
	const body = validateDeviceSettings(await readJsonBody(request))
	const previous = loadDeviceSettings()
	const existing = previous.wakeWord
	// Device settings edit hardware and detector tuning; chat controls own routing.
	body.wakeWord = {
		...(existing ?? { enabled: false, sessionId: "", phrase: "Clara", threshold: 0.1 }),
		...(body.wakeWord ? { phrase: body.wakeWord.phrase, threshold: body.wakeWord.threshold } : {}),
	}
	let saveError: DeviceSettingsPublishedError | undefined
	try {
		saveDeviceSettings(body)
	} catch (error) {
		if (!(error instanceof DeviceSettingsPublishedError)) throw error
		// Publication already happened. Reconcile live consumers before reporting the flush failure.
		saveError = error
	}
	const saved = loadDeviceSettings()
	if (saved.breathingVolume !== previous.breathingVolume) applyBreathingVolume(saved.breathingVolume ?? 0.25)
	await applySpeechVolume().catch((err: unknown) => console.error("Failed to update active speech volume:", err))
	await configureDefaultBreathing().catch((err: unknown) => console.error("Failed to apply default breathing:", err))
	await configureVoiceListener()
	reconcileMcpPool(body.mcpServers ?? [])
	configureActivityHeartbeat(body.activityHeartbeatMs)
	await reloadAutonomyTimers()
	if (saveError) error(500, saveError.message)
	return json({ ok: true })
}
