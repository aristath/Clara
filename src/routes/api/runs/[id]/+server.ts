import { error, json, type RequestEvent } from "@sveltejs/kit"
import { getRunRecord, listRunEvents } from "$lib/server/run-history"

export function GET({ params, url }: RequestEvent) {
	const id = params.id
	if (!id) error(400, "Run id is required")
	const run = getRunRecord(id)
	if (!run) error(404, "Run not found")
	const limit = Math.max(1, Math.min(1000, Number(url.searchParams.get("limit") ?? 500) || 500))
	return json({ run, events: listRunEvents(id, limit) })
}
