import { formatLocalDateTime } from "@clara/shared"
import { loadSettings } from "../core/settings"
import { dedupStoreMemoryRecord } from "../memory/dedup"
import { createMemoryStore } from "../memory/factory"
import { llmString } from "../llm/strings"
import type {
	MemoryIdQueryOperator,
	MemoryIdQuerySort,
	MemoryIdQueryWhere,
	MemoryMetadataFilters,
	MemoryRecord,
	MemorySearchMatch,
	MemoryStore,
	MemoryStoreUpdateInput,
} from "../memory/store"
import { optionalFiniteNumberArg, optionalStringArg, requiredStringArg, type BuiltinTool } from "./types"

export const memoryTools: BuiltinTool[] = [
	{
		name: "remember_memory",
		definition: {
			type: "function",
			function: {
				name: "remember_memory",
				description: "",
				parameters: {
					type: "object",
					properties: {
						content: { type: "string", description: "" },
						tags: { type: "array", items: { type: "string" }, description: "" },
						metadata: { type: "object", description: "" },
						dedup_filters: {
							type: "object",
							description: "",
							additionalProperties: { type: "string" },
							properties: {
								tags: { type: "array", items: { type: "string" } },
							},
						},
					},
					required: ["content"],
				},
			},
		},
		execute: async ({ content, tags, metadata, dedup_filters }) => {
			const text = coerceTextArg(content)
			const parsedTags = optionalStringArray(tags, "tags")
			const parsedMetadata = memoryMetadataArg(metadata)
			const store = await loadMemoryStore()
			const result = await dedupStoreMemoryRecord(store, text, {
				tags: parsedTags,
				metadata: parsedMetadata,
				dedupFilters: optionalDedupFiltersArg(dedup_filters),
			})
			if (result.status === "search_failed") {
				const stored = await store.store({ content: text, tags: parsedTags, metadata: parsedMetadata })
				return {
					ok: true,
					text: llmString("tool_results.memory.stored_after_search_failed", {
						memory_id: stored.id,
						warnings: joinWarnings(result.error),
					}),
					data: {
						action: "stored",
						memory_id: stored.id,
						warning: result.reason,
						error: result.error,
					},
				}
			}
			if (result.action === "reinforced") {
				return {
					ok: true,
					text: llmString("tool_results.memory.reinforced", {
						memory_id: result.duplicateId,
						reason: result.reason,
					}),
					data: {
						action: "reinforced",
						memory_id: result.duplicateId,
						reason: result.reason,
						candidates: result.candidates,
					},
				}
			}
			return {
				ok: true,
				text: llmString("tool_results.memory.stored", { memory_id: result.stored?.id }),
				data: {
					action: "stored",
					memory_id: result.stored?.id,
					candidates: result.candidates,
				},
			}
		},
	},
	{
		name: "search_memories",
		definition: {
			type: "function",
			function: {
				name: "search_memories",
				description: "",
				parameters: {
					type: "object",
					properties: {
						query: { type: "string", description: "" },
						limit: { type: "number", description: "" },
						domain: { type: "string", description: "" },
						symbol: { type: "string", description: "" },
						kind: { type: "string", description: "" },
						theme: { type: "string", description: "" },
						tags: { type: "array", items: { type: "string" }, description: "" },
					},
					required: ["query"],
				},
			},
		},
		execute: async ({ query, limit, domain, symbol, kind, theme, tags }) => {
			const store = await loadMemoryStore()
			const memories = await store.searchSimilar(requiredStringArg(query, "query"), {
				limit: boundedToolLimit(limit, 10, 1, 20),
				filters: metadataFilters({ domain, symbol, kind, theme, tags }),
			})
			return {
				ok: true,
				text: llmString("tool_results.memory.found_count", { count: memories.length, warnings: "" }),
				data: { memories: memories.map(publicSemanticMemory) },
			}
		},
	},
	{
		name: "list_memories",
		definition: {
			type: "function",
			function: {
				name: "list_memories",
				description: "",
				parameters: {
					type: "object",
					properties: {
						limit: { type: "integer", minimum: 1, maximum: 50, default: 50, description: "" },
						offset: { type: "integer", minimum: 0, default: 0, description: "" },
						domain: { type: "string", description: "" },
						symbol: { type: "string", description: "" },
						kind: { type: "string", description: "" },
						theme: { type: "string", description: "" },
						tags: { type: "array", items: { type: "string" }, description: "" },
					},
				},
			},
		},
		execute: async ({ limit, offset, domain, symbol, kind, theme, tags }) => {
			const pageSize = optionalFiniteNumberArg(limit, "limit") ?? 50
			const start = optionalFiniteNumberArg(offset, "offset") ?? 0
			if (!Number.isSafeInteger(pageSize) || pageSize < 1 || pageSize > 50)
				throw new Error(llmString("tool_errors.memory.page_size"))
			if (!Number.isSafeInteger(start) || start < 0) throw new Error(llmString("tool_errors.memory.offset"))
			const store = await loadMemoryStore()
			const result = await store.list({
				limit: pageSize,
				offset: start,
				filters: metadataFilters({ domain, symbol, kind, theme, tags }),
			})
			const count = result.items.length
			const nextOffset = count > 0 && start + count < result.total ? start + count : null
			return {
				ok: true,
				text: llmString("tool_results.memory.list_page", {
					count,
					total: result.total,
					offset: start,
					limit: pageSize,
					pagination:
						nextOffset === null
							? llmString("tool_results.memory.last_page")
							: llmString("tool_results.memory.next_page", { next_offset: nextOffset }),
				}),
				data: {
					total: result.total,
					returned: count,
					offset: start,
					limit: pageSize,
					next_offset: nextOffset,
					memories: result.items.map(publicSemanticMemory),
				},
			}
		},
	},
	{
		name: "query_memory_ids",
		definition: {
			type: "function",
			function: {
				name: "query_memory_ids",
				description: "",
				parameters: {
					type: "object",
					properties: {
						text: { type: "string", description: "" },
						text_fields: { type: "array", items: { type: "string" }, description: "" },
						tags_all: { type: "array", items: { type: "string" }, description: "" },
						tags_any: { type: "array", items: { type: "string" }, description: "" },
						tags_none: { type: "array", items: { type: "string" }, description: "" },
						where: {
							type: "array",
							description: "",
							items: {
								type: "object",
								properties: {
									field: { type: "string", description: "" },
									op: {
										type: "string",
										enum: [
											"eq",
											"ne",
											"contains",
											"starts_with",
											"ends_with",
											"gt",
											"gte",
											"lt",
											"lte",
											"exists",
											"not_exists",
											"in",
											"not_in",
										],
										description: "",
									},
									value: {
										anyOf: [
											{ type: "string" },
											{ type: "number" },
											{ type: "boolean" },
											{
												type: "array",
												items: {
													anyOf: [
														{ type: "string" },
														{ type: "number" },
														{ type: "boolean" },
													],
												},
											},
										],
										description: "",
									},
								},
								required: ["field", "op"],
							},
						},
						date_field: { type: "string", description: "" },
						date_from: { type: "string", description: "" },
						date_to: { type: "string", description: "" },
						sort: {
							type: "array",
							description: "",
							items: {
								type: "object",
								properties: {
									field: { type: "string", description: "" },
									direction: { type: "string", enum: ["asc", "desc"], description: "" },
								},
								required: ["field"],
							},
						},
						limit: { type: "number", description: "" },
						offset: { type: "number", description: "" },
					},
				},
			},
		},
		execute: async ({
			text,
			text_fields,
			tags_all,
			tags_any,
			tags_none,
			where,
			date_field,
			date_from,
			date_to,
			sort,
			limit,
			offset,
		}) => {
			const store = await loadMemoryStore()
			if (!store.queryIds)
				throw new Error("query_memory_ids requires a memory backend that supports direct ID queries")
			const ids = await store.queryIds({
				text: optionalStringArg(text, "text"),
				textFields: optionalStringArray(text_fields, "text_fields"),
				tagsAll: optionalStringArray(tags_all, "tags_all"),
				tagsAny: optionalStringArray(tags_any, "tags_any"),
				tagsNone: optionalStringArray(tags_none, "tags_none"),
				where: optionalMemoryIdWhere(where),
				dateField: optionalStringArg(date_field, "date_field"),
				dateFrom: optionalStringArg(date_from, "date_from"),
				dateTo: optionalStringArg(date_to, "date_to"),
				sort: optionalMemoryIdSort(sort),
				limit: optionalFiniteNumberArg(limit, "limit"),
				offset: optionalFiniteNumberArg(offset, "offset"),
			})
			return JSON.stringify(ids)
		},
	},
	{
		name: "update_memory",
		definition: {
			type: "function",
			function: {
				name: "update_memory",
				description: "",
				parameters: {
					type: "object",
					properties: {
						memory_id: { type: "string", description: "" },
						content: { type: "string", description: "" },
						tags: { type: "array", items: { type: "string" }, description: "" },
						metadata: { type: "object", description: "" },
					},
					required: ["memory_id"],
				},
			},
		},
		execute: async ({ memory_id, content, tags, metadata }) => {
			const memoryId = requiredStringArg(memory_id, "memory_id")
			const parsedTags = optionalStringArray(tags, "tags")
			const parsedMetadata = optionalRecord(metadata, "metadata")
			if (!hasValue(content) && !parsedTags && !parsedMetadata) {
				return {
					ok: true,
					text: llmString("tool_results.memory.no_update", { memory_id: memoryId }),
					data: { action: "ignored", memory_id: memoryId },
				}
			}
			const store = await loadMemoryStore()
			const input: MemoryStoreUpdateInput = {}
			if (hasValue(content)) input.content = optionalStringArg(content, "content") ?? ""
			if (parsedTags) input.tags = parsedTags
			if (parsedMetadata) input.metadata = parsedMetadata
			const memory = await store.update(memoryId, input)
			if (!memory) {
				return {
					ok: true,
					text: llmString("tool_results.memory.not_found", { memory_id: memoryId }),
					data: { action: "not_found", memory_id: memoryId },
				}
			}
			return {
				ok: true,
				text: llmString("tool_results.memory.updated", { memory_id: memory.id, warnings: "" }),
				data: { memory: publicSemanticMemory(memory) },
			}
		},
	},
	{
		name: "delete_memory",
		definition: {
			type: "function",
			function: {
				name: "delete_memory",
				description: "",
				parameters: {
					type: "object",
					properties: {
						memory_id: { type: "string", description: "" },
					},
					required: ["memory_id"],
				},
			},
		},
		execute: async ({ memory_id }) => {
			const memoryId = requiredStringArg(memory_id, "memory_id")
			const store = await loadMemoryStore()
			await store.delete(memoryId)
			return {
				ok: true,
				text: llmString("tool_results.memory.deleted", { memory_id: memoryId }),
				data: { action: "deleted", memory_id: memoryId, backend_deleted: true },
			}
		},
	},
]

function coerceTextArg(value: unknown): string {
	if (typeof value === "string") return value
	if (value === undefined || value === null) return ""
	try {
		return JSON.stringify(value)
	} catch {
		// JSON.stringify only throws on BigInt or circular structures. Stringify the
		// former directly; fall back to the default object representation otherwise.
		if (typeof value === "bigint") return value.toString()
		return Object.prototype.toString.call(value)
	}
}

async function loadMemoryStore(): Promise<MemoryStore> {
	return createMemoryStore(await loadSettings())
}

function publicSemanticMemory(memory: MemoryRecord | MemorySearchMatch): Record<string, unknown> {
	const record: Record<string, unknown> = {
		memory_id: memory.id,
		content: memory.content,
	}
	if (memory.tags !== undefined && memory.tags !== null) record.tags = memory.tags
	if (memory.metadata !== undefined && memory.metadata !== null) record.metadata = memory.metadata
	if (typeof memory.created_at === "number") record.created_at = formatLocalDateTime(memory.created_at)
	if (typeof memory.updated_at === "number") record.updated_at = formatLocalDateTime(memory.updated_at)
	if ("relevance" in memory && typeof memory.relevance === "number") record.relevance = memory.relevance
	if ("similarity" in memory && typeof memory.similarity === "number") record.similarity = memory.similarity
	return record
}

function metadataFilters(input: { tags?: unknown; [key: string]: unknown }): MemoryMetadataFilters | undefined {
	const filters: MemoryMetadataFilters = {}
	for (const [key, raw] of Object.entries(input)) {
		if (key === "tags") continue
		const value = optionalStringArg(raw, key)
		if (value?.trim()) filters[key] = value.trim()
	}
	const tags = optionalStringArray(input.tags, "tags")
	if (tags?.length) filters.tags = tags
	return Object.keys(filters).length ? filters : undefined
}

function memoryMetadataArg(value: unknown): Record<string, unknown> | undefined {
	const metadata = optionalRecord(value, "metadata")
	if (!metadata) return undefined
	const cleaned = { ...metadata }
	delete cleaned.primary_sector
	delete cleaned.sector
	return Object.keys(cleaned).length > 0 ? cleaned : undefined
}

function optionalDedupFiltersArg(value: unknown): MemoryMetadataFilters | undefined {
	const input = optionalRecord(value, "dedup_filters")
	if (!input) return undefined
	return metadataFilters(input)
}

function optionalStringArray(value: unknown, field: string): string[] | undefined {
	if (value === undefined || value === null) return undefined
	if (!Array.isArray(value)) throw new Error(llmString("tool_errors.array_of_strings_required", { field }))
	const items = value
		.map((item, index) => {
			if (typeof item !== "string")
				throw new Error(llmString("tool_errors.array_item_string_required", { field, index }))
			return item.trim()
		})
		.filter(Boolean)
	return items.length ? [...new Set(items)] : undefined
}

function optionalRecord(value: unknown, field: string): Record<string, unknown> | undefined {
	if (value === undefined || value === null) return undefined
	if (typeof value !== "object" || Array.isArray(value))
		throw new Error(llmString("tool_errors.object_required", { field }))
	return value as Record<string, unknown>
}

function optionalMemoryIdWhere(value: unknown): MemoryIdQueryWhere[] | undefined {
	if (value === undefined || value === null) return undefined
	if (!Array.isArray(value)) throw new Error(llmString("tool_errors.array_required", { field: "where" }))
	const filters = value.map((item, index) => {
		const record = requiredRecord(item, `where[${index}]`)
		const op = requiredMemoryIdOperator(record.op, `where[${index}].op`)
		return {
			field: requiredStringArg(record.field, `where[${index}].field`),
			op,
			value: optionalMemoryIdQueryValue(record.value, `where[${index}].value`),
		}
	})
	return filters.length ? filters : undefined
}

function optionalMemoryIdSort(value: unknown): MemoryIdQuerySort[] | undefined {
	if (value === undefined || value === null) return undefined
	if (!Array.isArray(value)) throw new Error(llmString("tool_errors.array_required", { field: "sort" }))
	const sort = value.map((item, index) => {
		const record = requiredRecord(item, `sort[${index}]`)
		const direction = optionalStringArg(record.direction, `sort[${index}].direction`)
		if (direction !== undefined && direction !== "asc" && direction !== "desc") {
			throw new Error("sort direction must be asc or desc")
		}
		const normalized: MemoryIdQuerySort = {
			field: requiredStringArg(record.field, `sort[${index}].field`),
		}
		if (direction === "asc" || direction === "desc") normalized.direction = direction
		return normalized
	})
	return sort.length ? sort : undefined
}

function requiredRecord(value: unknown, field: string): Record<string, unknown> {
	if (typeof value !== "object" || value === null || Array.isArray(value))
		throw new Error(llmString("tool_errors.object_required", { field }))
	return value as Record<string, unknown>
}

function requiredMemoryIdOperator(value: unknown, field: string): MemoryIdQueryOperator {
	const op = requiredStringArg(value, field)
	if (!MEMORY_ID_QUERY_OPERATORS.has(op as MemoryIdQueryOperator))
		throw new Error(`Unsupported memory ID query operator: ${op}`)
	return op as MemoryIdQueryOperator
}

function optionalMemoryIdQueryValue(value: unknown, field: string): MemoryIdQueryWhere["value"] {
	if (value === undefined || value === null) return undefined
	if (Array.isArray(value)) return value.map((item, index) => memoryIdScalarValue(item, `${field}[${index}]`))
	return memoryIdScalarValue(value, field)
}

function memoryIdScalarValue(value: unknown, field: string): string | number | boolean {
	if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") return value
	throw new Error(`${field} must be a string, number, boolean, or array of those values`)
}

function boundedToolLimit(value: unknown, fallback: number, min: number, max: number): number {
	if (value === undefined || value === null) return fallback
	if (typeof value !== "number" || !Number.isFinite(value)) return fallback
	return Math.max(min, Math.min(max, Math.floor(value)))
}

function hasValue(value: unknown): boolean {
	return value !== undefined && value !== null && value !== ""
}

function joinWarnings(...warnings: (string | undefined)[]): string {
	const kept = warnings.filter((warning): warning is string => Boolean(warning))
	return kept.length ? ` ${kept.join(" ")}` : ""
}

const MEMORY_ID_QUERY_OPERATORS = new Set<MemoryIdQueryOperator>([
	"eq",
	"ne",
	"contains",
	"starts_with",
	"ends_with",
	"gt",
	"gte",
	"lt",
	"lte",
	"exists",
	"not_exists",
	"in",
	"not_in",
])
