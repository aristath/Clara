import type { MemoryRecord } from "@clara/shared"
import {
	categorizedMetadata,
	editableMetadata,
	memoryCategories,
	normalizeTags,
	requiredContent,
} from "../../routes/memory-utils"
export interface MemorySearch {
	query: string
	category: string
	domain: string
	kind: string
	tag: string
	metadataField: string
	metadataValue: string
}
export const memoryDraft = (memory: MemoryRecord | null) => ({
	content: memory?.content ?? "",
	title: memory?.title ?? "",
	categories: memory ? memoryCategories(memory) : [],
	tags: Array.isArray(memory?.tags) ? memory.tags.filter((tag): tag is string => typeof tag === "string") : [],
	metadata: memory ? editableMetadata(memory) : "{}",
})
export function memoryFilters(input: MemorySearch) {
	const filters: Record<string, string | string[]> = {}
	if (input.category.trim()) filters.memory_type = input.category.trim()
	if (input.domain.trim()) filters.domain = input.domain.trim()
	if (input.kind.trim()) filters.kind = input.kind.trim()
	const tags = input.tag
		.split(",")
		.map((tag) => tag.trim())
		.filter(Boolean)
	if (tags.length) filters.tag = tags
	if (input.metadataField.trim() && input.metadataValue.trim())
		filters[input.metadataField.trim()] = input.metadataValue.trim()
	return filters
}

export function memoryLabels(memory: MemoryRecord) {
	return [
		...new Set(
			Object.entries(memory.taxonomies ?? {})
				.filter(([key]) => ["people", "topics", "memory_type"].includes(key))
				.flatMap(([, values]) => values.flatMap((value) => (value.type === "text" ? [value.text] : []))),
		),
	]
}
export function memoryInput(draft: ReturnType<typeof memoryDraft>, existing = false) {
	return {
		content: requiredContent(draft.content),
		tags: normalizeTags(draft.tags),
		metadata: categorizedMetadata(draft.metadata, draft.categories),
		...(existing || draft.title.trim() ? { title: draft.title.trim() } : {}),
	}
}
export function memoryRecallReason(reason: string, limit: number) {
	return (
		(
			{
				included: "Would be recalled",
				below_threshold: "Below threshold",
				outside_limit: `Outside top ${limit}`,
				disabled: "Automatic recall off",
				continuation: "Continuation message",
				duplicate: "Duplicate",
				empty: "Empty memory",
			} as Record<string, string>
		)[reason] ?? "No similarity score"
	)
}

/** Canonical comparison for a lost update receipt; object key order is immaterial. */
export function memoryInputsEqual(left: ReturnType<typeof memoryInput>, right: ReturnType<typeof memoryInput>) {
	const ordered = (value: unknown): unknown =>
		Array.isArray(value)
			? value.map(ordered)
			: value && typeof value === "object"
				? Object.fromEntries(
						Object.entries(value)
							.sort(([a], [b]) => a.localeCompare(b))
							.map(([key, item]) => [key, ordered(item)]),
					)
				: value
	return (
		JSON.stringify(ordered({ ...left, title: left.title ?? "" })) ===
		JSON.stringify(ordered({ ...right, title: right.title ?? "" }))
	)
}

export function memoryMatchesInput(record: MemoryRecord, input: ReturnType<typeof memoryInput>) {
	return memoryInputsEqual(memoryInput(memoryDraft(record), true), input)
}
