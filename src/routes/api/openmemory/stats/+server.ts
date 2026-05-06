import { json } from "@sveltejs/kit"
import { loadSettings } from "$lib/server/settings"
import { createMemoryStore } from "$lib/server/memory-store-factory"

export async function GET() {
	const settings = await loadSettings()
	const memoryStore = createMemoryStore(settings)
	const stats = await memoryStore.stats()
	return json({
		...stats,
		...memoryStore.diagnostics(),
	})
}
