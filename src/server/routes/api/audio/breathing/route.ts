import { currentBreathingStatus, endBreathing } from "$lib/server/integrations/breathing"
import { listBreathingPresets } from "$lib/server/integrations/breathing-presets"
import { json } from "$lib/server/http-kit"

export async function GET() {
	return json({ status: currentBreathingStatus(), presets: await listBreathingPresets() })
}

export async function DELETE() {
	await endBreathing()
	return json({ ok: true })
}
