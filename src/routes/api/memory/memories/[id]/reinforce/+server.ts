import { json, type RequestEvent } from "@sveltejs/kit"
import { loadSettings } from "$lib/server/core/settings"
import { createMemoryStore } from "$lib/server/memory/factory"

export async function POST({ params, request }: RequestEvent) {
	const settings = await loadSettings()
	let boost = 0.05
	try {
		const body = await request.json()
		if (typeof body.boost === "number") boost = body.boost
	} catch {}
	await createMemoryStore(settings).reinforce(params.id!, boost)
	return json({ ok: true })
}
