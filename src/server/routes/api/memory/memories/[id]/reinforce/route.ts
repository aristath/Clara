import { isLegacyMemory } from "$lib/server/memory/active"
import { error } from "$lib/server/http-kit"
import { json, type RequestEvent } from "$lib/server/http-kit"
import { loadSettings } from "$lib/server/core/settings"
import { createMemoryStore } from "$lib/server/memory/factory"
import { readOptionalJsonObjectBody } from "$lib/server/http"

export async function POST({ params, request }: RequestEvent) {
	const settings = await loadSettings()
	if (!isLegacyMemory(settings)) error(410, "This legacy-only memory operation is disabled")
	let boost = 0.05
	const body = await readOptionalJsonObjectBody(request)
	if (typeof body.boost === "number") boost = body.boost
	await createMemoryStore(settings).reinforce(params.id, boost)
	return json({ ok: true })
}
