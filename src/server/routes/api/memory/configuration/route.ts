import { songyaLocation, songyaOwners, songyaQuery } from "$lib/server/memory/songya"
import { join } from "node:path"
import { json } from "$lib/server/http-kit"
import { loadSettings } from "$lib/server/core/settings"
import type { MemoryConfiguration } from "@clara/shared"

export async function GET() {
	const settings = await loadSettings()
	const location = songyaLocation(settings)
	const config = await songyaQuery<{ model: string; base_url: string; incomplete: boolean }>(
		settings,
		"configuration",
	)
	return json({
		engine: "songya",
		store: location.store,
		config: location.config ?? join(location.store, "config.json"),
		...config,
		owners: songyaOwners(),
	} satisfies MemoryConfiguration)
}
