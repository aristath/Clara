import { json } from "$lib/server/http-kit"
import { loadSettings } from "$lib/server/core/settings"
import { ensureSchedulerStarted } from "$lib/server/scheduling/scheduler"

export async function GET() {
	await ensureSchedulerStarted()
	const settings = await loadSettings()
	return json(settings)
}
