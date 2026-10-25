import type { MemoryRecord } from "@clara/shared"

export function requiredContent(value: string): string {
	const content = value.trim()
	if (!content) throw new Error("content is required")
	return content
}

export function normalizeTags(value: string[]): string[] {
	return [...new Set(value.map((item) => item.trim()).filter(Boolean))]
}

function parseMetadata(value: string): Record<string, unknown> {
	const parsed = parseJson(value, {})
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
		throw new Error("metadata must be a JSON object")
	return parsed as Record<string, unknown>
}

function parseJson(value: string, fallback: unknown): unknown {
	const trimmed = value.trim()
	if (!trimmed) return fallback
	return JSON.parse(trimmed)
}

function jsonDraft(value: unknown, fallback: unknown): string {
	return JSON.stringify(value === null || value === undefined || value === "" ? fallback : value, null, 2)
}

function objectMetadata(value: unknown): Record<string, unknown> {
	return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {}
}

export function memoryCategories(memory: MemoryRecord): string[] {
	const values = memory.taxonomies?.memory_type
	if (values) return values.flatMap((value) => (value.type === "text" && value.text ? [value.text] : []))
	const category = objectMetadata(memory.metadata).memory_type
	return Array.isArray(category)
		? category.filter((value): value is string => typeof value === "string")
		: typeof category === "string"
			? [category]
			: []
}

export function categorizedMetadata(raw: string, categories: string[]): Record<string, unknown> {
	const metadata = parseMetadata(raw)
	delete metadata.memory_type
	const labels = normalizeTags(categories)
	if (labels.length) metadata.memory_type = labels.length === 1 ? labels[0] : labels
	return metadata
}

export function editableMetadata(memory: MemoryRecord): string {
	const metadata = { ...objectMetadata(memory.metadata) }
	delete metadata.memory_type
	delete metadata.tags
	return jsonDraft(metadata, {})
}

export function errorMessage(error: unknown): string {
	if (error instanceof SyntaxError) return `Invalid JSON: ${error.message}`
	return error instanceof Error ? error.message : String(error)
}
