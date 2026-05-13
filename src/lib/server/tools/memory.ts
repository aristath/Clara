import { currentUserId } from "../core/users"
import { formatLocalDateTime, LOCAL_DATETIME_FORMAT, recoverLocalDateTimeInput } from "$lib/local-datetime"
import { getAppHandle } from "../core/app-db"
import { loadSettings } from "../core/settings"
import { dedupStoreMemoryRecord } from "../memory/dedup"
import { createMemoryStore } from "../memory/factory"
import type { MemoryRecord, MemorySearchMatch, MemoryStore } from "../memory/store"
import {
	createWorkingMemory,
	deleteWorkingMemory,
	listWorkingMemories,
	updateWorkingMemory,
	type WorkingMemoryItem,
} from "../memory/working-memory"
import { optionalFiniteNumberArg, optionalStringArg, requiredStringArg, type BuiltinTool } from "./types"

export const memoryTools: BuiltinTool[] = [
	{
		name: "remember_memory",
		definition: {
			type: "function",
			function: {
				name: "remember_memory",
				description: "Store a memory for Clara. Add event_at when the memory is about a specific time.",
				parameters: {
					type: "object",
					properties: {
						content: { type: "string", description: "Self-contained fact, preference, plan, decision, or useful context to remember." },
						event_at: { type: "string", description: `Optional local datetime the memory is about, formatted as ${LOCAL_DATETIME_FORMAT}. ISO-like input is recovered with timezone offsets respected.` },
						tags: { type: "array", items: { type: "string" }, description: "Optional tags for filtering." },
						metadata: { type: "object", description: "Optional structured metadata such as domain, symbol, kind, theme, or source." },
					},
					required: ["content"],
				},
			},
		},
		execute: async ({ content, event_at, tags, metadata }) => {
			const text = coerceTextArg(content)
			const parsedTags = optionalStringArray(tags, "tags")
			const parsedMetadata = optionalRecord(metadata, "metadata")
			if (hasValue(event_at)) {
				const recovered = recoverLocalDateTimeInput(event_at, "event_at")
				const result = await createWorkingMemory({
					content: text,
					userId: currentUserId(),
					eventAt: recovered.timestamp,
					tags: parsedTags,
					metadata: parsedMetadata,
				})
				if (result.action === "ignored") {
					return {
						ok: true,
						text: `No memory was stored: ${result.reason}.`,
						data: {
							action: "ignored",
							reason: result.reason,
							...(recovered.warning ? { warning: recovered.warning } : {}),
						},
					}
				}
				const memory = requireMemory(result.memory)
				return {
					ok: true,
					text: `Stored memory ${memory.memoryId} for ${formatLocalDateTime(memory.eventAt)}.${joinWarnings(recovered.warning, result.warning)}`,
					data: {
						action: "stored",
						memory_id: memory.memoryId,
						event_at: formatLocalDateTime(memory.eventAt),
						...dataWarnings(recovered.warning, result.warning),
					},
				}
			}
			const store = await loadMemoryStore()
			const result = await dedupStoreMemoryRecord(store, text, {
				tags: parsedTags,
				metadata: parsedMetadata,
			})
			if (result.status === "search_failed") {
				const stored = await store.store({ content: text, tags: parsedTags, metadata: parsedMetadata })
				return {
					ok: true,
					text: `Stored memory ${stored.id}. Duplicate search failed first, so the memory was saved directly.${joinWarnings(result.error)}`,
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
					text: `Reinforced existing memory ${result.duplicateId}: ${result.reason}.`,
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
				text: `Stored memory ${result.stored?.id}.`,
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
				description: "Search Clara's stored memories by meaning and optional metadata filters.",
				parameters: {
					type: "object",
					properties: {
						query: { type: "string", description: "What to search for." },
						limit: { type: "number", description: "Maximum memories to return, 1-20. Defaults to 10." },
						domain: { type: "string", description: "Optional exact metadata domain filter." },
						symbol: { type: "string", description: "Optional exact metadata symbol filter." },
						kind: { type: "string", description: "Optional exact metadata kind filter." },
						theme: { type: "string", description: "Optional exact metadata theme filter." },
						tags: { type: "array", items: { type: "string" }, description: "Optional tag filters." },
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
				text: `Found ${memories.length} memor${memories.length === 1 ? "y" : "ies"}.`,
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
				description: "List memories. Use from/to to list memories with event times; otherwise this lists durable memories.",
				parameters: {
					type: "object",
					properties: {
						from: { type: "string", description: `Optional local lower bound, formatted as ${LOCAL_DATETIME_FORMAT}. ISO-like input is recovered with timezone offsets respected.` },
						to: { type: "string", description: `Optional local upper bound, formatted as ${LOCAL_DATETIME_FORMAT}. ISO-like input is recovered with timezone offsets respected.` },
						limit: { type: "number", description: "Maximum memories to return, 1-100. Defaults to 25." },
						domain: { type: "string", description: "Optional exact metadata domain filter for durable memories." },
						symbol: { type: "string", description: "Optional exact metadata symbol filter for durable memories." },
						kind: { type: "string", description: "Optional exact metadata kind filter for durable memories." },
						theme: { type: "string", description: "Optional exact metadata theme filter for durable memories." },
						tags: { type: "array", items: { type: "string" }, description: "Optional tag filters for durable memories." },
					},
				},
			},
		},
		execute: async ({ from, to, limit, domain, symbol, kind, theme, tags }) => {
			const warnings: string[] = []
			const parsedFrom = parseOptionalToolDateTime(from, "from", warnings)
			const parsedTo = parseOptionalToolDateTime(to, "to", warnings)
			if (parsedFrom !== undefined || parsedTo !== undefined) {
				const result = await listWorkingMemories({
					userId: currentUserId(),
					status: "all",
					from: parsedFrom,
					to: parsedTo,
					limit: optionalFiniteNumberArg(limit, "limit"),
				})
				return {
					ok: true,
					text: `Found ${result.memories.length} memor${result.memories.length === 1 ? "y" : "ies"}.${warnings.length ? ` ${warnings.join(" ")}` : ""}`,
					data: {
						memories: result.memories.map(publicMemoryItem),
						...(warnings.length ? { warnings } : {}),
					},
				}
			}
			const store = await loadMemoryStore()
			const result = await store.list({
				limit: boundedToolLimit(limit, 25, 1, 100),
				filters: metadataFilters({ domain, symbol, kind, theme, tags }),
			})
			return {
				ok: true,
				text: `Found ${result.items.length} memor${result.items.length === 1 ? "y" : "ies"}.`,
				data: {
					memories: result.items.map(publicSemanticMemory),
					total: result.total,
				},
			}
		},
	},
	{
		name: "update_memory",
		definition: {
			type: "function",
			function: {
				name: "update_memory",
				description: "Update a memory by ID. Supplying event_at attaches or changes the memory's event time.",
				parameters: {
					type: "object",
					properties: {
						memory_id: { type: "string", description: "Memory ID from remember_memory, search_memories, or list_memories." },
						content: { type: "string", description: "Replacement content. Optional if only changing event_at." },
						event_at: { type: "string", description: `Replacement local datetime, formatted as ${LOCAL_DATETIME_FORMAT}. ISO-like input is recovered with timezone offsets respected.` },
						tags: { type: "array", items: { type: "string" }, description: "Optional replacement tags." },
						metadata: { type: "object", description: "Optional metadata fields to merge into the memory." },
					},
					required: ["memory_id"],
				},
			},
		},
		execute: async ({ memory_id, content, event_at, tags, metadata }) => {
			const memoryId = requiredStringArg(memory_id, "memory_id")
			const recovered = event_at === undefined || event_at === null || event_at === ""
				? null
				: recoverLocalDateTimeInput(event_at, "event_at")
			const parsedTags = optionalStringArray(tags, "tags")
			const parsedMetadata = optionalRecord(metadata, "metadata")
			const app = getAppHandle()
			const hasEventIndex = Boolean(app.getWorkingMemory(memoryId))
			if (hasEventIndex) {
				let metadataUpdate: MemoryRecord | null = null
				if (parsedTags || parsedMetadata) {
					const store = await loadMemoryStore()
					metadataUpdate = await store.update(memoryId, {
						...(hasValue(content) ? { content: optionalStringArg(content, "content") ?? "" } : {}),
						...(parsedTags ? { tags: parsedTags } : {}),
						...(parsedMetadata ? { metadata: parsedMetadata } : {}),
					})
					if (!metadataUpdate) {
						return {
							ok: true,
							text: `Memory ${memoryId} was not found.`,
							data: { action: "not_found", memory_id: memoryId },
						}
					}
				}
				if (!hasValue(content) && !recovered) {
					return {
						ok: true,
						text: `Updated memory ${memoryId}.`,
						data: { memory: publicSemanticMemory(requireMemory(metadataUpdate)) },
					}
				}
				const input: Parameters<typeof updateWorkingMemory>[0] = {
					memoryId,
					userId: currentUserId(),
				}
				if (content !== undefined && content !== null) input.content = optionalStringArg(content, "content")
				if (recovered) input.eventAt = recovered.timestamp
				const result = await updateWorkingMemory(input)
				return {
					ok: true,
					text: `Updated memory ${result.memory.memoryId}.${joinWarnings(recovered?.warning, result.warning)}`,
					data: {
						memory: publicMemoryItem(result.memory),
						...dataWarnings(recovered?.warning, result.warning),
					},
				}
			}
			if (recovered) {
				const store = await loadMemoryStore()
				const memory = hasValue(content) || parsedTags || parsedMetadata
					? await store.update(memoryId, {
						...(hasValue(content) ? { content: optionalStringArg(content, "content") ?? "" } : {}),
						...(parsedTags ? { tags: parsedTags } : {}),
						...(parsedMetadata ? { metadata: parsedMetadata } : {}),
					})
					: await store.get(memoryId)
				if (!memory) {
					return {
						ok: true,
						text: `Memory ${memoryId} was not found.`,
						data: { action: "not_found", memory_id: memoryId },
					}
				}
				const row = app.upsertWorkingMemory({
					memoryId,
					userId: currentUserId(),
					eventAt: recovered.timestamp,
					content: memory.content,
				})
				return {
					ok: true,
					text: `Updated memory ${memoryId} for ${formatLocalDateTime(row.eventAt)}.${joinWarnings(recovered.warning)}`,
					data: {
						memory: publicMemoryItem({
							memoryId: row.memoryId,
							userId: row.userId,
							status: row.status,
							eventAt: row.eventAt,
							eventAtLocal: formatLocalDateTime(row.eventAt),
							content: memory.content,
							createdAt: row.createdAt,
							updatedAt: row.updatedAt,
						}),
						...dataWarnings(recovered.warning),
					},
				}
			}
			if (!hasValue(content) && !parsedTags && !parsedMetadata) {
				return {
					ok: true,
					text: `No update was requested for memory ${memoryId}.`,
					data: { action: "ignored", memory_id: memoryId },
				}
			}
			const store = await loadMemoryStore()
			const memory = await store.update(memoryId, {
				...(hasValue(content) ? { content: optionalStringArg(content, "content") ?? "" } : {}),
				...(parsedTags ? { tags: parsedTags } : {}),
				...(parsedMetadata ? { metadata: parsedMetadata } : {}),
			})
			if (!memory) {
				return {
					ok: true,
					text: `Memory ${memoryId} was not found.`,
					data: { action: "not_found", memory_id: memoryId },
				}
			}
			return {
				ok: true,
				text: `Updated memory ${memory.id}.`,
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
				description: "Delete a memory.",
				parameters: {
					type: "object",
					properties: {
						memory_id: { type: "string", description: "Memory ID to delete." },
					},
					required: ["memory_id"],
				},
			},
		},
		execute: async ({ memory_id }) => {
			const memoryId = requiredStringArg(memory_id, "memory_id")
			if (!getAppHandle().getWorkingMemory(memoryId)) {
				const store = await loadMemoryStore()
				await store.delete(memoryId)
				return {
					ok: true,
					text: `Deleted memory ${memoryId}.`,
					data: { action: "deleted", memory_id: memoryId, backend_deleted: true },
				}
			}
			const memory = await deleteWorkingMemory({ memoryId, userId: currentUserId() })
			return {
				ok: true,
				text: memory.backendDeleted
					? `Deleted memory ${memory.memory.memoryId}.`
					: `Deleted memory ${memory.memory.memoryId} locally, but semantic backend deletion did not complete.${joinWarnings(memory.warning)}`,
				data: {
					action: memory.backendDeleted ? "deleted" : "deleted_locally",
					memory: publicMemoryItem(memory.memory),
					backend_deleted: memory.backendDeleted,
					local_deleted: memory.localDeleted,
					...dataWarnings(memory.warning),
				},
			}
		},
	},
]

function requireMemory<T>(memory: T | null): T {
	if (!memory) throw new Error("Memory was not stored")
	return memory
}

function parseOptionalToolDateTime(value: unknown, field: string, warnings: string[]): number | undefined {
	if (value === undefined || value === null || value === "") return undefined
	const recovered = recoverLocalDateTimeInput(value, field)
	if (recovered.warning) warnings.push(recovered.warning)
	return recovered.timestamp
}

function coerceTextArg(value: unknown): string {
	if (typeof value === "string") return value
	if (value === undefined || value === null) return ""
	try {
		return JSON.stringify(value)
	} catch {
		return String(value)
	}
}

function publicMemoryItem(memory: WorkingMemoryItem): Record<string, unknown> {
	return {
		memory_id: memory.memoryId,
		event_at: memory.eventAtLocal,
		content: memory.content,
		created_at: formatLocalDateTime(memory.createdAt),
		updated_at: formatLocalDateTime(memory.updatedAt),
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
	if (memory.primary_sector) record.primary_sector = memory.primary_sector
	if (typeof memory.created_at === "number") record.created_at = formatLocalDateTime(memory.created_at)
	if (typeof memory.updated_at === "number") record.updated_at = formatLocalDateTime(memory.updated_at)
	if ("relevance" in memory && typeof memory.relevance === "number") record.relevance = memory.relevance
	if ("similarity" in memory && typeof memory.similarity === "number") record.similarity = memory.similarity
	return record
}

function metadataFilters(input: {
	domain?: unknown
	symbol?: unknown
	kind?: unknown
	theme?: unknown
	tags?: unknown
}): Record<string, string | string[]> | undefined {
	const filters: Record<string, string | string[]> = {}
	for (const key of ["domain", "symbol", "kind", "theme"] as const) {
		const value = optionalStringArg(input[key], key)
		if (value?.trim()) filters[key] = value.trim()
	}
	const tags = optionalStringArray(input.tags, "tags")
	if (tags?.length) filters.tags = tags
	return Object.keys(filters).length ? filters : undefined
}

function optionalStringArray(value: unknown, field: string): string[] | undefined {
	if (value === undefined || value === null) return undefined
	if (!Array.isArray(value)) throw new Error(`${field} must be an array of strings`)
	const items = value.map((item, index) => {
		if (typeof item !== "string") throw new Error(`${field}[${index}] must be a string`)
		return item.trim()
	}).filter(Boolean)
	return items.length ? [...new Set(items)] : undefined
}

function optionalRecord(value: unknown, field: string): Record<string, unknown> | undefined {
	if (value === undefined || value === null) return undefined
	if (typeof value !== "object" || Array.isArray(value)) throw new Error(`${field} must be an object`)
	return value as Record<string, unknown>
}

function boundedToolLimit(value: unknown, fallback: number, min: number, max: number): number {
	if (value === undefined || value === null) return fallback
	if (typeof value !== "number" || !Number.isFinite(value)) return fallback
	return Math.max(min, Math.min(max, Math.floor(value)))
}

function hasValue(value: unknown): boolean {
	return value !== undefined && value !== null && value !== ""
}

function joinWarnings(...warnings: Array<string | undefined>): string {
	const kept = warnings.filter((warning): warning is string => Boolean(warning))
	return kept.length ? ` ${kept.join(" ")}` : ""
}

function dataWarnings(...warnings: Array<string | undefined>): Record<string, unknown> {
	const kept = warnings.filter((warning): warning is string => Boolean(warning))
	if (!kept.length) return {}
	if (kept.length === 1) return { warning: kept[0] }
	return { warnings: kept }
}
