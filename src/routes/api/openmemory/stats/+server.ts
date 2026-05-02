import { json } from "@sveltejs/kit"
import { loadSettings } from "$lib/server/settings"
import { getOpenMemoryStats, openMemoryBaseUrl, openMemoryDbPath } from "$lib/server/openmemory"

export async function GET() {
	const settings = await loadSettings()
	const stats = await getOpenMemoryStats(settings)
	return json({
		...stats,
		baseUrl: openMemoryBaseUrl(settings),
		dbPath: openMemoryDbPath(settings),
	})
}
