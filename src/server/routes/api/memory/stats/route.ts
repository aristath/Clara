import { songyaQuery, songyaOwners } from "$lib/server/memory/songya"
import { json } from "$lib/server/http-kit"
import { loadSettings } from "$lib/server/core/settings"

export async function GET() {
	const result = await songyaQuery<{
		counts: Record<string, number>
		diagnostics?: { path: string; message: string }[]
	}>(await loadSettings(), "stats", { owners: songyaOwners() })
	return json({
		engine: "songya",
		totalMemories: result.counts.memories ?? 0,
		entities: result.counts.entities ?? 0,
		stories: result.counts.stories ?? 0,
		topics: result.counts.topics ?? 0,
		diagnostics: result.diagnostics,
	})
}
