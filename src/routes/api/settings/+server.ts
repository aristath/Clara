import { json } from "@sveltejs/kit"
import { loadSettings } from "$lib/server/settings"
import { ensureSchedulerStarted } from "$lib/server/tasks/scheduler"

export async function GET() {
	await ensureSchedulerStarted()
	const settings = await loadSettings()
	return json(settings)
}
