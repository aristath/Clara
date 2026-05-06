import { error, json, type RequestEvent } from "@sveltejs/kit"
import { loadSettings } from "$lib/server/settings"
import { createMemoryStore } from "$lib/server/memory-store-factory"

export async function GET({ params }: RequestEvent) {
	const settings = await loadSettings()
	const memory = await createMemoryStore(settings).get(params.id!)
	if (!memory) error(404, "Memory not found")
	return json(memory)
}

export async function DELETE({ params }: RequestEvent) {
	const settings = await loadSettings()
	await createMemoryStore(settings).delete(params.id!)
	return json({ ok: true })
}
