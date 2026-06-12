import { error } from "$lib/server/http-kit"
import { isRecord } from "$lib/server/http"
import type { MemoryMetadataFilters } from "$lib/server/memory/store"

export function memoryContent(body: Record<string, unknown>): string {
	const value = body.content ?? body.memory
	if (value === undefined || value === null) error(400, "Memory content is required")
	if (typeof value !== "string") error(400, "Memory content must be a string")
	const content = value.trim()
	if (!content) error(400, "Memory content is required")
	return content
}

export function optionalMemoryTags(value: unknown): string[] | undefined {
	if (value === undefined || value === null) return undefined
	if (!Array.isArray(value)) error(400, "tags must be an array of strings")
	const tags = value
		.map((item, index) => {
			if (typeof item !== "string") error(400, `tags[${index}] must be a string`)
			return item.trim()
		})
		.filter(Boolean)
	return tags.length ? tags : undefined
}

export function optionalMemoryMetadata(value: unknown): Record<string, unknown> | undefined {
	if (value === undefined || value === null) return undefined
	if (!isRecord(value)) error(400, "metadata must be an object")
	return value
}

export function optionalMemoryDedupFilters(value: unknown): MemoryMetadataFilters | undefined {
	if (value === undefined || value === null) return undefined
	if (!isRecord(value)) error(400, "dedupFilters must be an object")
	const filters: MemoryMetadataFilters = {}
	for (const [key, raw] of Object.entries(value)) {
		if (key === "tags") {
			const tags = optionalMemoryTags(raw)
			if (tags) filters.tags = tags
			continue
		}
		if (raw === undefined || raw === null || raw === "") continue
		if (typeof raw !== "string") error(400, `dedupFilters.${key} must be a string`)
		const text = raw.trim()
		if (text) filters[key] = text
	}
	return Object.keys(filters).length ? filters : undefined
}

export { boundedQueryInteger, optionalBodyNumber } from "$lib/server/http"
