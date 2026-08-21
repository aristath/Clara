import { json } from "$lib/server/http-kit"
import { loadSettings } from "$lib/server/core/settings"

export async function GET() {
	const settings = await loadSettings()
	return json(settings)
}
