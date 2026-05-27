import { json, type RequestEvent } from "$lib/server/http-kit"
import { loadSettings } from "$lib/server/core/settings"
import { createMemoryStore } from "$lib/server/memory/factory"
import { readOptionalJsonObjectBody } from "$lib/server/http"

export async function POST({ params, request }: RequestEvent) {
	const settings = await loadSettings()
	let boost = 0.05
	const body = await readOptionalJsonObjectBody(request)
	if (typeof body.boost === "number") boost = body.boost
	await createMemoryStore(settings).reinforce(params.id!, boost)
	return json({ ok: true })
}
