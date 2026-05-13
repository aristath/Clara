import { currentUserId } from "../core/users"
import { formatLocalDateTime, LOCAL_DATETIME_FORMAT, recoverLocalDateTimeInput } from "$lib/local-datetime"
import {
	createWorkingMemory,
	deleteWorkingMemory,
	listWorkingMemories,
	resolveWorkingMemory,
	updateWorkingMemory,
	type WorkingMemoryItem,
} from "../memory/working-memory"
import { optionalFiniteNumberArg, optionalStringArg, requiredStringArg, type BuiltinTool } from "./types"

export const memoryTools: BuiltinTool[] = [
	{
		name: "remember_working_memory",
		definition: {
			type: "function",
			function: {
				name: "remember_working_memory",
				description: "Store a time-relevant short-term memory for Clara to consider in chat and autonomy context.",
				parameters: {
					type: "object",
					properties: {
						content: { type: "string", description: "Self-contained time-relevant fact to remember." },
						event_at: { type: "string", description: `Local datetime the memory is about, formatted as ${LOCAL_DATETIME_FORMAT}. If omitted or malformed, the tool recovers instead of failing.` },
					},
					required: ["content"],
				},
			},
		},
		execute: async ({ content, event_at }) => {
			const recovered = recoverLocalDateTimeInput(event_at, "event_at")
			const result = await createWorkingMemory({
				content: coerceTextArg(content),
				userId: currentUserId(),
				eventAt: recovered.timestamp,
			})
			if (result.action === "ignored") {
				return {
					ok: true,
					text: `No working memory was stored: ${result.reason}.`,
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
				text: `Stored working memory ${memory.memoryId} for ${formatLocalDateTime(memory.eventAt)}.${joinWarnings(recovered.warning, result.warning)}`,
				data: {
					action: "stored",
					memory_id: memory.memoryId,
					event_at: formatLocalDateTime(memory.eventAt),
					...dataWarnings(recovered.warning, result.warning),
				},
			}
		},
	},
	{
		name: "list_working_memories",
		definition: {
			type: "function",
			function: {
				name: "list_working_memories",
				description: "List Clara's working memories with IDs so they can be verified, updated, resolved, or deleted.",
				parameters: {
					type: "object",
					properties: {
						status: { type: "string", enum: ["active", "resolved", "all"], description: "Which memories to list. Defaults to active." },
						from: { type: "string", description: `Optional local lower bound, formatted as ${LOCAL_DATETIME_FORMAT}. ISO-like input is recovered with timezone offsets respected.` },
						to: { type: "string", description: `Optional local upper bound, formatted as ${LOCAL_DATETIME_FORMAT}. ISO-like input is recovered with timezone offsets respected.` },
						limit: { type: "number", description: "Maximum memories to return, 1-100. Defaults to 25." },
					},
				},
			},
		},
		execute: async ({ status, from, to, limit }) => {
			const warnings: string[] = []
			const parsedFrom = parseOptionalToolDateTime(from, "from", warnings)
			const parsedTo = parseOptionalToolDateTime(to, "to", warnings)
			const result = await listWorkingMemories({
				userId: currentUserId(),
				status: parseWorkingMemoryStatus(status),
				from: parsedFrom,
				to: parsedTo,
				limit: optionalFiniteNumberArg(limit, "limit"),
			})
			return {
				ok: true,
				text: `Found ${result.memories.length} working memor${result.memories.length === 1 ? "y" : "ies"}.${warnings.length ? ` ${warnings.join(" ")}` : ""}`,
				data: {
					memories: result.memories.map(publicMemoryItem),
					...(warnings.length ? { warnings } : {}),
				},
			}
		},
	},
	{
		name: "update_working_memory",
		definition: {
			type: "function",
			function: {
				name: "update_working_memory",
				description: "Update a working memory by ID. Content edits replace the underlying memory safely and resolve the old row.",
				parameters: {
					type: "object",
					properties: {
						memory_id: { type: "string", description: "Working memory ID from list_working_memories or remember_working_memory." },
						content: { type: "string", description: "Replacement content. Optional if only changing status or event_at." },
						event_at: { type: "string", description: `Replacement local datetime, formatted as ${LOCAL_DATETIME_FORMAT}. ISO-like input is recovered with timezone offsets respected.` },
						status: { type: "string", description: "Optional replacement status. active/open/unresolved keeps it active; resolved/done/completed/cancelled/deleted closes it." },
					},
					required: ["memory_id"],
				},
			},
		},
		execute: async ({ memory_id, content, event_at, status }) => {
			const recovered = event_at === undefined || event_at === null || event_at === ""
				? null
				: recoverLocalDateTimeInput(event_at, "event_at")
			const input: Parameters<typeof updateWorkingMemory>[0] = {
				memoryId: requiredStringArg(memory_id, "memory_id"),
				userId: currentUserId(),
			}
			if (content !== undefined && content !== null) input.content = optionalStringArg(content, "content")
			if (recovered) input.eventAt = recovered.timestamp
			const parsedStatus = parseWorkingMemoryStatus(status, false)
			if (parsedStatus) input.status = parsedStatus
			const result = await updateWorkingMemory(input)
			return {
				ok: true,
				text: `Updated working memory ${result.memory.memoryId}.${joinWarnings(recovered?.warning, result.warning)}`,
				data: {
					memory: publicMemoryItem(result.memory),
					...dataWarnings(recovered?.warning, result.warning),
				},
			}
		},
	},
	{
		name: "resolve_working_memory",
		definition: {
			type: "function",
			function: {
				name: "resolve_working_memory",
				description: "Mark a working memory as resolved so it no longer appears as active context.",
				parameters: {
					type: "object",
					properties: {
						memory_id: { type: "string", description: "Working memory ID to resolve." },
					},
					required: ["memory_id"],
				},
			},
		},
		execute: async ({ memory_id }) => {
			const memory = await resolveWorkingMemory({
				memoryId: requiredStringArg(memory_id, "memory_id"),
				userId: currentUserId(),
			})
			return {
				ok: true,
				text: `Resolved working memory ${memory.memoryId}.`,
				data: { memory: publicMemoryItem(memory) },
			}
		},
	},
	{
		name: "delete_working_memory",
		definition: {
			type: "function",
			function: {
				name: "delete_working_memory",
				description: "Delete a working memory from the memory backend and mark its time index as resolved.",
				parameters: {
					type: "object",
					properties: {
						memory_id: { type: "string", description: "Working memory ID to delete." },
					},
					required: ["memory_id"],
				},
			},
		},
		execute: async ({ memory_id }) => {
			const memory = await deleteWorkingMemory({
				memoryId: requiredStringArg(memory_id, "memory_id"),
				userId: currentUserId(),
			})
			return {
				ok: true,
				text: memory.backendDeleted
					? `Deleted working memory ${memory.memory.memoryId}.`
					: `Deleted working memory ${memory.memory.memoryId} locally, but semantic backend deletion did not complete.${joinWarnings(memory.warning)}`,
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
	if (!memory) throw new Error("Working memory was not stored")
	return memory
}

function parseOptionalToolDateTime(value: unknown, field: string, warnings: string[]): number | undefined {
	if (value === undefined || value === null || value === "") return undefined
	const recovered = recoverLocalDateTimeInput(value, field)
	if (recovered.warning) warnings.push(recovered.warning)
	return recovered.timestamp
}

function parseWorkingMemoryStatus(value: unknown): "active" | "resolved" | "all"
function parseWorkingMemoryStatus(value: unknown, allowAll: true): "active" | "resolved" | "all"
function parseWorkingMemoryStatus(value: unknown, allowAll?: false): "active" | "resolved" | undefined
function parseWorkingMemoryStatus(value: unknown, allowAll = true): "active" | "resolved" | "all" | undefined {
	if (value === undefined || value === null || value === "") return allowAll ? "active" : undefined
	if (typeof value !== "string") return allowAll ? "active" : undefined
	const normalized = value.trim().toLowerCase()
	if (ACTIVE_STATUS_SYNONYMS.has(normalized)) return "active"
	if (RESOLVED_STATUS_SYNONYMS.has(normalized)) return "resolved"
	if (allowAll && normalized === "all") return "all"
	return allowAll ? "active" : undefined
}

const ACTIVE_STATUS_SYNONYMS = new Set(["active", "open", "pending", "unresolved", "todo"])
const RESOLVED_STATUS_SYNONYMS = new Set(["resolved", "done", "complete", "completed", "closed", "cancelled", "canceled", "deleted", "remove", "removed"])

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
		status: memory.status,
		event_at: memory.eventAtLocal,
		content: memory.content,
		created_at: formatLocalDateTime(memory.createdAt),
		updated_at: formatLocalDateTime(memory.updatedAt),
	}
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
