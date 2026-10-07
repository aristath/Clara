import { json } from "$lib/server/http-kit"
import { voiceListenerStatus, configureVoiceListener } from "$lib/server/audio/voice-listener"
import { currentUserId } from "$lib/server/core/users"
import { loadDeviceSettings, saveDeviceSettings } from "$lib/server/core/settings"

export function GET() {
	return json(voiceListenerStatus())
}

export async function DELETE() {
	const settings = loadDeviceSettings()
	if (settings.wakeWord?.userId === currentUserId()) {
		settings.wakeWord.enabled = false
		saveDeviceSettings(settings)
		await configureVoiceListener()
	}
	return json({ ok: true })
}
