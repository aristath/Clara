import { error, json, type RequestEvent } from "@sveltejs/kit"
import { dedupStoreOpenMemoryRecord } from "$lib/server/openmemory-dedup"
import { loadSettings } from "$lib/server/settings"

export async function POST({ request }: RequestEvent) {
	const settings = await loadSettings()
	const body = await request.json()
	const content = String(body.content ?? body.memory ?? "").trim()
	if (!content) error(400, "OpenMemory memory content is required")
	const tags = Array.isArray(body.tags) ? body.tags.map(String).filter(Boolean) : undefined
	const metadata = body.metadata && typeof body.metadata === "object" && !Array.isArray(body.metadata)
		? body.metadata as Record<string, unknown>
		: undefined
	const userId = body.user_id ? String(body.user_id) : undefined
	const limit = typeof body.limit === "number" ? body.limit : undefined
	const boost = typeof body.boost === "number" ? body.boost : undefined
	const result = await dedupStoreOpenMemoryRecord(settings, content, { tags, metadata, userId, limit, boost })
	return json(result)
}
