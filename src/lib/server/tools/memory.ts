import { currentUserId } from "../core/users"
import { createWorkingMemory } from "../memory/working-memory"
import { optionalBooleanArg, optionalStringArg, requiredStringArg, type BuiltinTool } from "./types"

export const memoryTools: BuiltinTool[] = [
	{
		name: "remember_working_memory",
		definition: {
			type: "function",
			function: {
				name: "remember_working_memory",
				description: "Store a short-term memory with a defined lifecycle, optionally scheduling a notification reminder.",
				parameters: {
					type: "object",
					properties: {
						content: { type: "string", description: "Self-contained fact to remember temporarily." },
						active_until: { type: "string", description: "ISO 8601 time after which this stops being active working memory." },
						event_at: { type: "string", description: "Optional ISO 8601 time of the event this memory is about." },
						reminder_at: { type: "string", description: "Optional ISO 8601 time to notify the user." },
						reminder_message: { type: "string", description: "Notification text. Required when reminder_at is set." },
						silent: { type: "boolean", description: "If true, send the reminder silently." },
					},
					required: ["content", "active_until"],
				},
			},
		},
		execute: async ({ content, active_until, event_at, reminder_at, reminder_message, silent }) => {
			if (active_until === undefined || active_until === null || active_until === "") {
				throw new Error("active_until is required")
			}
			const activeUntilText = requiredStringArg(active_until, "active_until")
			const reminderAtText = optionalStringArg(reminder_at, "reminder_at")?.trim()
			const reminderMessage = optionalStringArg(reminder_message, "reminder_message")?.trim()
			if (reminderAtText && !reminderMessage) {
				throw new Error("reminder_message is required when reminder_at is set")
			}
			const result = await createWorkingMemory({
				content: requiredStringArg(content, "content"),
				userId: currentUserId(),
				activeUntil: parseIsoTimestamp(activeUntilText, "active_until"),
				eventAt: parseOptionalIsoTimestamp(event_at, "event_at"),
				reminder: reminderAtText ? {
					dueAt: parseIsoTimestamp(reminderAtText, "reminder_at"),
					message: reminderMessage!,
					silent: optionalBooleanArg(silent, "silent") === true,
				} : null,
			})
			return {
				ok: true,
				text: result.actions.length
					? `Stored working memory ${result.memory.memoryId} and scheduled ${result.actions.length} action.`
					: `Stored working memory ${result.memory.memoryId}.`,
				data: {
					memory_id: result.memory.memoryId,
					action_count: result.actions.length,
				},
			}
		},
	},
]

function parseOptionalIsoTimestamp(value: unknown, field: string): number | null {
	if (value === undefined || value === null || value === "") return null
	return parseIsoTimestamp(optionalStringArg(value, field) ?? "", field)
}

function parseIsoTimestamp(value: string, field: string): number {
	const timestamp = Date.parse(value.trim())
	if (!Number.isFinite(timestamp)) throw new Error(`${field} must be a valid ISO 8601 timestamp`)
	return timestamp
}
