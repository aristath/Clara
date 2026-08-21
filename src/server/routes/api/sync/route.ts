/**
 * POST /api/sync — the pipe changefeed endpoint (SPEC §6).
 *
 * Body: { cursors: Record<entity, cursor>, batchCap?: number }
 *   Log cursors: {id, del} (or null/absent for baseline).
 *   State cursors: the version string echoed from the previous response.
 *
 * Response: { entities, batchSha256, truncated } — exactly the shape the
 * @clara/pipe sync client consumes. Auth: standard user auth (cookie or
 * service); the pipe edge (M3) calls this over loopback with the paired
 * device's loopback token.
 */

import { json, type RequestEvent } from "$lib/server/http-kit"
import { computeUserSync } from "$lib/server/sync/changelog"
import { isRecord } from "$lib/server/http"

const MAX_BATCH_CAP = 5000

export async function POST({ request }: RequestEvent) {
	let body: unknown
	try {
		body = await request.json()
	} catch {
		return json({ error: "Invalid JSON body" }, { status: 400 })
	}
	if (!isRecord(body)) return json({ error: "Body must be an object" }, { status: 400 })

	const cursors = isRecord(body.cursors) ? body.cursors : {}
	let batchCap = 500
	if (typeof body.batchCap === "number" && Number.isInteger(body.batchCap) && body.batchCap > 0) {
		batchCap = Math.min(body.batchCap, MAX_BATCH_CAP)
	}

	try {
		const result = await computeUserSync(cursors as Record<string, never>, batchCap)
		return json(result)
	} catch (err) {
		return json({ error: err instanceof Error ? err.message : "Sync failed" }, { status: 500 })
	}
}
