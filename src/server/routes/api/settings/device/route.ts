import { error, json, type RequestEvent } from "$lib/server/http-kit"
import { saveDeviceSettingsFromEditor, SettingsPublishedError, type SettingsChange } from "$lib/server/core/settings"
import type { DeviceSettings } from "$lib/types/settings"
import { readJsonBody } from "$lib/server/http"
import { configureActivityHeartbeat } from "$lib/server/observability/activity"
import { reloadAutonomyTimers } from "$lib/server/autonomy/service"
import { reconcileMcpPool } from "$lib/server/integrations/mcp-pool"
import { configureVoiceListener } from "$lib/server/audio/voice-listener"
import { applyBreathingVolume } from "$lib/server/integrations/breathing-output"
import { applySpeechVolume } from "$lib/server/integrations/audio-output"
import { configureDefaultBreathing } from "$lib/server/integrations/breathing"

let edits: Promise<unknown> = Promise.resolve()
export function POST(event: RequestEvent): Promise<Response> {
	const pending = edits.catch(() => undefined).then(() => save(event))
	edits = pending
	return pending
}
async function save({ request }: RequestEvent): Promise<Response> {
	let change: SettingsChange<DeviceSettings>
	let saveError: SettingsPublishedError | undefined
	try {
		change = await saveDeviceSettingsFromEditor(await readJsonBody(request))
	} catch (error) {
		if (!(error instanceof SettingsPublishedError)) throw error
		saveError = error
		change = error.result as SettingsChange<DeviceSettings>
	}
	const { previous, saved } = change
	if (saved.breathingVolume !== previous.breathingVolume) applyBreathingVolume(saved.breathingVolume ?? 0.25)
	await applySpeechVolume().catch((err: unknown) => console.error("Failed to update active speech volume:", err))
	await configureDefaultBreathing().catch((err: unknown) => console.error("Failed to apply default breathing:", err))
	await configureVoiceListener()
	reconcileMcpPool(saved.mcpServers ?? [])
	configureActivityHeartbeat(saved.activityHeartbeatMs)
	await reloadAutonomyTimers()
	if (saveError) error(500, saveError.message)
	return json({ ok: true })
}
