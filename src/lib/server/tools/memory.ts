import { currentUserId } from "../core/users"
import { createWorkingMemory } from "../memory/working-memory"
import { requiredStringArg, type BuiltinTool } from "./types"

export const memoryTools: BuiltinTool[] = [
	{
		name: "remember_working_memory",
		definition: {
			type: "function",
			function: {
				name: "remember_working_memory",
				description: "Store a time-relevant short-term memory. The heartbeat may notify the user when event_at is due.",
				parameters: {
					type: "object",
					properties: {
						content: { type: "string", description: "Self-contained fact to remember temporarily." },
						event_at: { type: "string", description: "ISO 8601 time when this memory becomes relevant." },
					},
					required: ["content", "event_at"],
				},
			},
		},
		execute: async ({ content, event_at }) => {
			if (event_at === undefined || event_at === null || event_at === "") {
				throw new Error("event_at is required")
			}
			const result = await createWorkingMemory({
				content: requiredStringArg(content, "content"),
				userId: currentUserId(),
				eventAt: parseIsoTimestamp(requiredStringArg(event_at, "event_at"), "event_at"),
			})
			return {
				ok: true,
				text: `Stored working memory ${result.memory.memoryId}.`,
				data: {
					memory_id: result.memory.memoryId,
				},
			}
		},
	},
]

function parseIsoTimestamp(value: string, field: string): number {
	const timestamp = Date.parse(value.trim())
	if (!Number.isFinite(timestamp)) throw new Error(`${field} must be a valid ISO 8601 timestamp`)
	return timestamp
}
