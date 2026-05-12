import { currentUserId } from "../core/users"
import { LOCAL_DATETIME_FORMAT, parseLocalDateTimeOrLegacyIso } from "$lib/local-datetime"
import { createWorkingMemory } from "../memory/working-memory"
import { requiredStringArg, type BuiltinTool } from "./types"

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
						event_at: { type: "string", description: `Local datetime the memory is about, formatted as ${LOCAL_DATETIME_FORMAT}.` },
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
				eventAt: parseLocalDateTimeOrLegacyIso(requiredStringArg(event_at, "event_at"), "event_at"),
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
