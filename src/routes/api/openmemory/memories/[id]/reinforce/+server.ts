import { json, type RequestEvent } from "@sveltejs/kit"
import { loadSettings } from "$lib/server/settings"
import { reinforceOpenMemoryRecord } from "$lib/server/openmemory"

export async function POST({ params, request }: RequestEvent) {
	const settings = await loadSettings()
	let boost = 0.05
	try {
		const body = await request.json()
		if (typeof body.boost === "number") boost = body.boost
	} catch {}
	await reinforceOpenMemoryRecord(settings, params.id!, boost)
	return json({ ok: true })
}
