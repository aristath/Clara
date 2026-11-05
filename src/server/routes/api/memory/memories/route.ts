import { error, json, type RequestEvent } from "$lib/server/http-kit"
import { loadSettings } from "$lib/server/core/settings"
import { createMemoryStore } from "$lib/server/memory/factory"
import { readJsonObjectBody } from "$lib/server/http"
import {
	boundedQueryInteger,
	assertMemoryCollection,
	memoryContent,
	memoryDetails,
	optionalMemoryMetadata,
	optionalMemoryTags,
} from "../request"
import type { MemoryMetadataFilters } from "$lib/server/memory/store"

export async function GET({ url, request }: RequestEvent) {
	const limit = boundedQueryInteger(url.searchParams.get("limit"), "limit", 25, 1, 100)
	const offset = boundedQueryInteger(url.searchParams.get("offset"), "offset", 0, 0, Number.MAX_SAFE_INTEGER)
	const query = url.searchParams.get("q") ?? undefined
	const filters = memoryMetadataFilters(url.searchParams)
	const settings = await loadSettings()
	assertMemoryCollection(settings, request)
	const memoryStore = createMemoryStore(settings)
	const result = await memoryStore.list({ query, filters, limit, offset })
	return json(result)
}

export async function POST({ request }: RequestEvent) {
	const body = await readJsonObjectBody(request)
	const requestId = body.requestId ?? undefined
	if (
		requestId !== undefined &&
		(typeof requestId !== "string" || !requestId.trim() || requestId.trim().length > 512 - "ui:".length)
	)
		error(400, "requestId must be a nonempty stable request identifier")
	const content = memoryContent(body)
	const tags = optionalMemoryTags(body.tags)
	const metadata = optionalMemoryMetadata(body.metadata)
	const settings = await loadSettings()
	assertMemoryCollection(settings, request)
	const memoryStore = createMemoryStore(settings)
	const stored = await memoryStore.store({
		content,
		tags,
		metadata,
		...memoryDetails(body),
		...(typeof requestId === "string" ? { operationId: "ui:" + requestId.trim() } : {}),
	})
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
