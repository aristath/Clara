import { json, type RequestEvent } from "@sveltejs/kit"
import { listRunRecords } from "$lib/server/run-history"

export function GET({ url }: RequestEvent) {
	const limit = Math.max(1, Math.min(200, Number(url.searchParams.get("limit") ?? 50) || 50))
	return json(listRunRecords(limit))
}
