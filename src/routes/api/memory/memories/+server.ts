import { json, type RequestEvent } from "@sveltejs/kit"
import { loadSettings } from "$lib/server/core/settings"
import { createMemoryStore } from "$lib/server/memory/factory"
import { readJsonObjectBody } from "$lib/server/http"
import { boundedQueryInteger, memoryContent, optionalMemoryMetadata, optionalMemoryTags } from "../request"

export async function GET({ url }: RequestEvent) {
	const limit = boundedQueryInteger(url.searchParams.get("limit"), "limit", 25, 1, 100)
	const offset = boundedQueryInteger(url.searchParams.get("offset"), "offset", 0, 0, Number.MAX_SAFE_INTEGER)
	const sector = url.searchParams.get("sector") ?? undefined
	const query = url.searchParams.get("q") ?? undefined
	const settings = await loadSettings()
	const memoryStore = createMemoryStore(settings)
	const result = await memoryStore.list({ query, sector, limit, offset })
	return json(result)
}

export async function POST({ request }: RequestEvent) {
	const body = await readJsonObjectBody(request)
	const content = memoryContent(body)
	const tags = optionalMemoryTags(body.tags)
	const metadata = optionalMemoryMetadata(body.metadata)
	const settings = await loadSettings()
	const memoryStore = createMemoryStore(settings)
	const stored = await memoryStore.store({ content, tags, metadata })
	return json(stored, { status: 201 })
}
