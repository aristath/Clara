import { json, type RequestEvent } from "@sveltejs/kit"
import { loadSettings, saveSettings } from "$lib/server/settings"
import type { Settings } from "$lib/server/settings"
import { validateSettings } from "$lib/server/validation"
import { ensureSchedulerStarted } from "$lib/server/tasks/scheduler"

export async function GET() {
	await ensureSchedulerStarted()
	const settings = await loadSettings()
	return json(settings)
}

export async function POST({ request }: RequestEvent) {
	await ensureSchedulerStarted()
	const body: Settings = validateSettings(await request.json())
	await saveSettings(body)
	return json({ ok: true })
}
