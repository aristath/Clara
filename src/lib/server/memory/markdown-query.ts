import type { MemoryIdQueryOptions, MemoryIdQueryWhere } from "./store"
import type { MarkdownMemoryEngine, EngineFilter } from "./markdown-engine"
import { publicRecord } from "./markdown"
import { firstNonEmpty } from "@clara/shared"

/** Compatibility for the existing JSONB ID-query contract; native queries use typed indexes directly. */
export async function queryCompatibleIds(
	engine: MarkdownMemoryEngine,
	options: MemoryIdQueryOptions,
): Promise<string[]> {
	const all: EngineFilter[] = [
		...(options.tagsAll ?? []).map(
			(text): EngineFilter => ({ taxonomy: "tags", op: "eq", value: { type: "text", text } }),
		),
		...(options.tagsNone ?? []).map(
			(text): EngineFilter => ({ taxonomy: "tags", op: "ne", value: { type: "text", text } }),
		),
	]
	const any = (options.tagsAny ?? []).map(
		(text): EngineFilter => ({ taxonomy: "tags", op: "eq", value: { type: "text", text } }),
	)
	const candidates = await engine.run("query", { all, any, limit: Number.MAX_SAFE_INTEGER })
	const fields = options.textFields?.length ? options.textFields : ["data", "textLemmatized"]
	const sort = options.sort?.length ? options.sort : [{ field: "updatedAt", direction: "desc" }]
	const rows: { id: string; keys: string[] }[] = []
	for (let offset = 0; offset < candidates.items.length; offset += 256) {
		const documents = await engine.run("get-many", {
			ids: candidates.items.slice(offset, offset + 256).map((hit) => hit.id),
		})
		for (const document of documents.items) {
			const record = publicRecord(document)
			const payload: Record<string, unknown> = {
				...(record.metadata as Record<string, unknown>),
				data: record.content,
				createdAt: document.record.created_at,
				updatedAt: document.record.updated_at,
				id: record.id,
			}
			const field = (name: string) => payload[canonicalField(name)]
			if (
				options.text?.trim() &&
				!fields.some((name) =>
					jsonText(field(name))?.toLowerCase().includes(options.text!.trim().toLowerCase()),
				)
			)
				continue
			if (!(options.where ?? []).every((filter) => matches(payload, filter))) continue
			const date = jsonText(field(firstNonEmpty(options.dateField) ?? "as_of"))
			if (options.dateFrom?.trim() && (date === null || date < options.dateFrom.trim())) continue
			if (options.dateTo?.trim() && (date === null || date > options.dateTo.trim())) continue
			rows.push({ id: record.id, keys: sort.map((item) => jsonText(field(item.field)) ?? "") })
		}
	}
	rows.sort((a, b) => {
		for (let i = 0; i < sort.length; i++) {
			const order = a.keys[i] < b.keys[i] ? -1 : a.keys[i] > b.keys[i] ? 1 : 0
			if (order) return sort[i].direction === "asc" ? order : -order
		}
		return a.id < b.id ? -1 : a.id > b.id ? 1 : 0
	})
	const offset = Math.max(0, Math.trunc(options.offset ?? 0))
	const limit = options.limit === undefined ? rows.length : Math.max(0, Math.trunc(options.limit))
	return rows.slice(offset, offset + limit).map((row) => row.id)
}

function canonicalField(name: string): string {
	const field = name.trim()
	if (!/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(field)) throw new Error(`Invalid memory filter field: ${name}`)
	return field === "content" || field === "memory" ? "data" : field
}
function jsonText(value: unknown): string | null {
	return value === undefined || value === null ? null : typeof value === "string" ? value : JSON.stringify(value)
}
function matches(payload: Record<string, unknown>, filter: MemoryIdQueryWhere): boolean {
	const key = canonicalField(filter.field)
	const actual = jsonText(payload[key])
	if (filter.op === "exists") return Object.hasOwn(payload, key)
	if (filter.op === "not_exists") return !Object.hasOwn(payload, key)
	if (filter.op === "in" || filter.op === "not_in") {
		const values = (Array.isArray(filter.value) ? filter.value : filter.value === undefined ? [] : [filter.value])
			.map(String)
			.map((s) => s.trim())
			.filter(Boolean)
		if (!values.length) throw new Error(`Memory ID query operator ${filter.op} requires at least one value`)
		return actual !== null && (filter.op === "in" ? values.includes(actual) : !values.includes(actual))
	}
	if (filter.value === undefined || Array.isArray(filter.value))
		throw new Error(`Memory ID query operator ${filter.op} requires a scalar value`)
	const expected = String(filter.value)
	if (filter.op === "ne") return actual !== expected
	if (actual === null) return false
	switch (filter.op) {
		case "eq":
			return actual === expected
		case "contains":
			return actual.toLowerCase().includes(expected.toLowerCase())
		case "starts_with":
			return actual.toLowerCase().startsWith(expected.toLowerCase())
		case "ends_with":
			return actual.toLowerCase().endsWith(expected.toLowerCase())
		case "gt":
			return actual > expected
		case "gte":
			return actual >= expected
		case "lt":
			return actual < expected
		case "lte":
			return actual <= expected
		default:
			throw new Error(`Unsupported memory ID query operator: ${String(filter.op)}`)
	}
}
