import { error, json, type RequestEvent } from "$lib/server/http-kit"
import { loadSettings, saveUserPreferences } from "$lib/server/core/settings"
import { validateUserPreferences } from "$lib/server/core/settings-validation"
import { readJsonBody } from "$lib/server/http"
import { getDefaultBreathingPreset } from "$lib/server/integrations/sound-breathing"
import { configureDefaultBreathing } from "$lib/server/integrations/breathing"

export async function POST({ request }: RequestEvent) {
	const body = validateUserPreferences(await readJsonBody(request))
	if (body.defaultBreathingPreset) {
		try {
			await getDefaultBreathingPreset(body.defaultBreathingPreset)
		} catch (err) {
			error(400, err instanceof Error ? err.message : "Invalid breathing preset")
		}
	}
	const previous = await loadSettings()
	await saveUserPreferences(body)
	await configureDefaultBreathing(
		body.defaultBreathingPreset !== undefined && body.defaultBreathingPreset !== previous.defaultBreathingPreset,
	).catch((err: unknown) => console.error("Failed to apply default breathing:", err))
	return json({ ok: true })
}
