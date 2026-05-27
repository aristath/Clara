import { json } from "$lib/server/http-kit"
import { loadSettings } from "$lib/server/core/settings"
import { createMemoryStore } from "$lib/server/memory/factory"

export async function GET() {
	const settings = await loadSettings()
	const memoryStore = createMemoryStore(settings)
	const stats = await memoryStore.stats()
	return json({
		...stats,
		...memoryStore.diagnostics(),
	})
}
