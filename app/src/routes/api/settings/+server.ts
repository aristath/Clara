import { json } from "@sveltejs/kit"
import { loadSettings, saveSettings } from "$lib/server/settings"
import type { Settings } from "$lib/server/settings"

export async function GET() {
	const settings = await loadSettings()
	return json(settings)
}

export async function POST({ request }) {
	const body: Settings = await request.json()
	await saveSettings(body)
	return json({ ok: true })
}
