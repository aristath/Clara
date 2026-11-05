import { assertMemoryCollection } from "../request"
import { json, type RequestEvent } from "$lib/server/http-kit"
import { loadSettings } from "$lib/server/core/settings"
import { createMemoryStore } from "$lib/server/memory/factory"

export async function GET(event?: Pick<RequestEvent, "request">) {
	const settings = await loadSettings()
	assertMemoryCollection(settings, event?.request)
	const memoryStore = createMemoryStore(settings)
	const stats = await memoryStore.stats()
	return json({
		...stats,
		...memoryStore.diagnostics(),
	})
}
