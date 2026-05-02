import { json, type RequestEvent } from "@sveltejs/kit"
import { loadSettings } from "$lib/server/settings"
import { listOpenMemoryRecords } from "$lib/server/openmemory"

export async function GET({ url }: RequestEvent) {
	const settings = await loadSettings()
	const limit = Number(url.searchParams.get("limit") ?? 25)
	const offset = Number(url.searchParams.get("offset") ?? 0)
	const sector = url.searchParams.get("sector") ?? undefined
	const query = url.searchParams.get("q") ?? undefined
	const result = await listOpenMemoryRecords(settings, { query, sector, limit, offset })
	return json(result)
}
