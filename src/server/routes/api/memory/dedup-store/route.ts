import { isLegacyMemory } from "$lib/server/memory/active"
import { error } from "$lib/server/http-kit"
import { json, type RequestEvent } from "$lib/server/http-kit"
import { dedupStoreMemoryRecord } from "$lib/server/memory/dedup"
import { createMemoryStore } from "$lib/server/memory/factory"
import { loadSettings } from "$lib/server/core/settings"
import { readJsonObjectBody } from "$lib/server/http"
import {
	memoryContent,
	optionalBodyNumber,
	optionalMemoryDedupFilters,
	optionalMemoryMetadata,
	optionalMemoryTags,
} from "../request"

export async function POST({ request }: RequestEvent) {
	const body = await readJsonObjectBody(request)
	const content = memoryContent(body)
	const tags = optionalMemoryTags(body.tags)
	const metadata = optionalMemoryMetadata(body.metadata)
	const dedupFilters = optionalMemoryDedupFilters(body.dedupFilters)
	const limit = optionalBodyNumber(body.limit, "limit")
	const boost = optionalBodyNumber(body.boost, "boost")
	const settings = await loadSettings()
	if (!isLegacyMemory(settings)) error(410, "This legacy-only memory operation is disabled")
	const result = await dedupStoreMemoryRecord(createMemoryStore(settings), content, {
		tags,
		metadata,
		dedupFilters,
		limit,
		boost,
	})
	if (result.status === "search_failed") return json(result, { status: 503 })
	return json(result)
}
