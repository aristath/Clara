import { isLegacyMemory } from "$lib/server/memory/active"
import { songyaQuery, songyaOwners, songyaWrite } from "$lib/server/memory/songya"
import { json, type RequestEvent } from "$lib/server/http-kit"
import { loadSettings } from "$lib/server/core/settings"
import { createMemoryStore } from "$lib/server/memory/factory"
import { readJsonObjectBody } from "$lib/server/http"
import {
	boundedQueryInteger,
	memoryContent,
	memoryDetails,
	optionalMemoryMetadata,
	optionalMemoryTags,
} from "../request"
import type { MemoryMetadataFilters } from "$lib/server/memory/store"

export async function GET({ url }: RequestEvent) {
	const limit = boundedQueryInteger(url.searchParams.get("limit"), "limit", 25, 1, 100)
	const offset = boundedQueryInteger(url.searchParams.get("offset"), "offset", 0, 0, Number.MAX_SAFE_INTEGER)
	const query = url.searchParams.get("q") ?? undefined
	const filters = memoryMetadataFilters(url.searchParams)
	const settings = await loadSettings()
	if (!isLegacyMemory(settings)) {
		const user = url.searchParams.get("user")
		return json(
			await songyaQuery(settings, "list", {
				text: query,
				kind: url.searchParams.get("kind") ?? "memories",
				owners: user ? [user] : songyaOwners(),
				limit,
				offset,
			}),
		)
	}

	const memoryStore = createMemoryStore(settings)
	const result = await memoryStore.list({ query, filters, limit, offset })
	return json(result)
}

export async function POST({ request }: RequestEvent) {
	const body = await readJsonObjectBody(request)
	const settings = await loadSettings()
	if (!isLegacyMemory(settings))
		return json(
			await songyaWrite(settings, "save_memory", body, request.headers.get("Idempotency-Key") ?? undefined),
			{ status: 201 },
		)
	const content = memoryContent(body)
	const tags = optionalMemoryTags(body.tags)
	const metadata = optionalMemoryMetadata(body.metadata)
	const memoryStore = createMemoryStore(settings)
	const stored = await memoryStore.store({ content, tags, metadata, ...memoryDetails(body) })
	return json(stored, { status: 201 })
}

function memoryMetadataFilters(params: URLSearchParams): MemoryMetadataFilters | undefined {
	const filters: MemoryMetadataFilters = {}
	for (const [key, raw] of params) {
		if (MEMORY_QUERY_PARAMS.has(key)) continue
		const value = raw.trim()
		if (value) filters[key] = value
	}
	const tags = params
		.getAll("tag")
		.flatMap((value) => value.split(","))
		.map((value) => value.trim())
		.filter(Boolean)
	if (tags.length > 0) filters.tags = [...new Set(tags)]
	return Object.keys(filters).length > 0 ? filters : undefined
}

const MEMORY_QUERY_PARAMS = new Set(["q", "limit", "offset", "tag"])
