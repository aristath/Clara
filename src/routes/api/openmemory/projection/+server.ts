import { json } from "@sveltejs/kit"
import { loadSettings } from "$lib/server/settings"
import { getOpenMemoryProjection } from "$lib/server/openmemory"

export async function GET() {
	const settings = await loadSettings()
	return json(getOpenMemoryProjection(settings))
}
