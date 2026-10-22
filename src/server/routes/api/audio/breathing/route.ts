import { currentBreathingStatus, endBreathing } from "$lib/server/integrations/breathing"
import { json } from "$lib/server/http-kit"

export function GET() {
	return json({ status: currentBreathingStatus() })
}

export async function DELETE() {
	await endBreathing()
	return json({ ok: true })
}
