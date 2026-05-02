import { error, json, type RequestEvent } from "@sveltejs/kit"
import { loadSettings } from "$lib/server/settings"
import { deleteOpenMemoryRecord, getOpenMemoryRecord } from "$lib/server/openmemory"

export async function GET({ params }: RequestEvent) {
	const settings = await loadSettings()
	const memory = await getOpenMemoryRecord(settings, params.id!)
	if (!memory) error(404, "Memory not found")
	return json(memory)
}

export async function DELETE({ params }: RequestEvent) {
	const settings = await loadSettings()
	await deleteOpenMemoryRecord(settings, params.id!)
	return json({ ok: true })
}
