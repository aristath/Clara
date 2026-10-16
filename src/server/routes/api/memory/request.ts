import { error } from "$lib/server/http-kit"
import { isRecord } from "$lib/server/http"
import type { MemoryMetadataFilters, MemoryStoreUpdateInput } from "$lib/server/memory/store"

export function memoryDetails(
	body: Record<string, unknown>,
): Pick<MemoryStoreUpdateInput, "title" | "kind" | "taxonomies" | "originalAccount"> {
	const fields: Pick<MemoryStoreUpdateInput, "title" | "kind" | "taxonomies" | "originalAccount"> = {}
	for (const name of ["title", "kind"] as const) {
		if (!Object.hasOwn(body, name)) continue
		if (typeof body[name] !== "string" || (name === "title" && !body[name].trim()))
			error(400, `${name} must be ${name === "title" ? "a nonempty" : "a"} string`)
		fields[name] = body[name].trim()
	}
	if (Object.hasOwn(body, "taxonomies")) {
		if (
			!isRecord(body.taxonomies) ||
			Object.values(body.taxonomies).some(
				(values) =>
					!Array.isArray(values) ||
					values.some((value) => !isRecord(value) || typeof value.type !== "string"),
			)
		)
			error(400, "taxonomies must map names to arrays of typed values")
		fields.taxonomies = body.taxonomies as NonNullable<MemoryStoreUpdateInput["taxonomies"]>
	}
	if (Object.hasOwn(body, "originalAccount")) {
		if (body.originalAccount !== null && (typeof body.originalAccount !== "string" || !body.originalAccount.trim()))
			error(400, "originalAccount must be nonempty text or null to clear attached evidence")
		fields.originalAccount = body.originalAccount
	}
	return fields
}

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
