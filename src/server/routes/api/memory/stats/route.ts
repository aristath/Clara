import { isLegacyMemory } from "$lib/server/memory/active"
import { songyaQuery, songyaOwners } from "$lib/server/memory/songya"
import { json } from "$lib/server/http-kit"
import { loadSettings } from "$lib/server/core/settings"
import { createMemoryStore } from "$lib/server/memory/factory"

export async function GET() {
	const settings = await loadSettings()
	if (!isLegacyMemory(settings)) {
		const result = await songyaQuery<{
			counts: Record<string, number>
			diagnostics?: { path: string; message: string }[]
		}>(settings, "stats", { owners: songyaOwners() })
		return json({
			engine: "songya",
			totalMemories: result.counts.memories ?? 0,
			entities: result.counts.entities ?? 0,
			stories: result.counts.stories ?? 0,
			topics: result.counts.topics ?? 0,
			diagnostics: result.diagnostics,
		})
	}

	const memoryStore = createMemoryStore(settings)
	const stats = await memoryStore.stats()
	return json({
		...stats,
		...memoryStore.diagnostics(),
	})
}
