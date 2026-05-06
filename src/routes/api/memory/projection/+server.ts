import { json } from "@sveltejs/kit"
import { loadSettings } from "$lib/server/settings"
import { createMemoryStore } from "$lib/server/memory-store-factory"

export async function GET() {
	const settings = await loadSettings()
	const memoryStore = createMemoryStore(settings)
	if (!memoryStore.projection) {
		return json({
			items: [],
			source: memoryStore.backend,
			method: "unsupported",
			dimensions: 0,
			generatedAt: Date.now(),
			cacheKey: `${memoryStore.backend}:unsupported`,
		})
	}
	return json(await memoryStore.projection())
}
