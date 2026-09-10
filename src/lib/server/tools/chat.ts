import { formatPreviousChatResults, searchPreviousChats } from "../chat/search"
import { loadSettings } from "../core/settings"
import { optionalFiniteNumberArg, requiredStringArg, type BuiltinTool } from "./types"
import type { ToolContext, ToolResult } from "./types"
import type { Database as DatabaseType } from "better-sqlite3"
import { getSessionsHandle } from "../core/user-db"
import { displayText, parseStoredContent } from "$lib/types/chat"

export const chatTools: BuiltinTool[] = [
	{
		name: "search_previous_chats",
		definition: {
			type: "function",
			function: {
				name: "search_previous_chats",
				description: "",
				parameters: {
					type: "object",
					properties: {
						query: {
							type: "string",
							description: "",
						},
						limit: {
							type: "number",
							description: "",
						},
					},
					required: ["query"],
				},
			},
		},
		execute: async ({ query, limit }) => {
			const text = requiredStringArg(query, "query").trim()
			const settings = await loadSettings()
			const results = await searchPreviousChats(settings, text, {
				limit: optionalFiniteNumberArg(limit, "limit"),
			})
			return {
				ok: true,
				text: formatPreviousChatResults(results),
				data: { count: results.length, results },
			}
		},
	},
	{
		name: "read_chat_messages",
		definition: {
			type: "function",
			function: {
				name: "read_chat_messages",
				description: "",
				parameters: {
					type: "object",
					properties: {
						session_id: { type: "string", description: "" },
						summary_id: { type: "number", description: "" },
						message_ids: { type: "array", items: { type: "number" }, description: "" },
						from_id: { type: "number", description: "" },
						to_id: { type: "number", description: "" },
						before: { type: "number", description: "" },
						after: { type: "number", description: "" },
					},
				},
			},
		},
		execute: (args, ctx) => readChatMessages(args, ctx),
	},
]

interface RawMessageRow {
	id: number
	session_id: string
	role: string
	content: string
}

export function readChatMessages(
	args: Record<string, unknown>,
	ctx: ToolContext = {},
	database: DatabaseType = getSessionsHandle().db,
): ToolResult {
	const activeSessionId = ctx.sessionId?.trim()
	if (!activeSessionId) throw new Error("read_chat_messages requires an active chat session")
	const sessionId =
		typeof args.session_id === "string" && args.session_id.trim() ? args.session_id.trim() : activeSessionId
	const summaryId = boundedInteger(args.summary_id, "summary_id", -1, 1)
	const selection =
		summaryId > 0 ? summarySourceSelection(summaryId, sessionId, database) : requestedMessageSelection(args)
	const allRows = database
		.prepare(
			`SELECT id, session_id, role, content FROM messages
			 WHERE session_id = ? AND kind = 'raw' AND state = 'final' ORDER BY id`,
		)
		.all(sessionId) as RawMessageRow[]
	const indexes = new Map(allRows.map((row, index) => [row.id, index]))
	const requestedIds =
		selection.type === "ids"
			? selection.ids
			: allRows.filter((row) => row.id >= selection.from && row.id <= selection.to).map((row) => row.id)
	if (requestedIds.length === 0 || (selection.type === "ids" && requestedIds.some((id) => !indexes.has(id)))) {
		throw new Error(`One or more requested messages do not belong to session '${sessionId}'`)
	}
	const before = boundedInteger(args.before, "before", 0, 0, 20)
	const after = boundedInteger(args.after, "after", 0, 0, 20)
	const selectedIndexes = requestedIds.map((id) => indexes.get(id)!)
	const start = Math.max(0, Math.min(...selectedIndexes) - before)
	const end = Math.min(allRows.length, Math.max(...selectedIndexes) + after + 1)
	const rows = allRows.slice(start, end)
	return {
		ok: true,
		text: rows
			.map((row) => `Message #${row.id} (${row.role}): ${displayText(parseStoredContent(row.content))}`)
			.join("\n\n"),
		data: {
			messageIds: rows.map((row) => row.id),
			count: rows.length,
			...(summaryId > 0 ? { summaryId } : {}),
			sessionId,
		},
	}
}

function summarySourceSelection(
	summaryId: number,
	sessionId: string,
	database: DatabaseType,
): { type: "ids"; ids: number[] } {
	const rows = database
		.prepare(
			`SELECT r.raw_message_id AS id
		 FROM summary_raw_sources r
		 JOIN messages s ON s.id = r.summary_message_id
		 WHERE r.summary_message_id = ? AND s.session_id = ?
		 ORDER BY r.ordinal`,
		)
		.all(summaryId, sessionId) as { id: number }[]
	if (rows.length === 0) throw new Error(`Context summary #${summaryId} does not belong to session '${sessionId}'`)
	return { type: "ids", ids: rows.map((row) => row.id) }
}

function requestedMessageSelection(
	args: Record<string, unknown>,
): { type: "ids"; ids: number[] } | { type: "range"; from: number; to: number } {
	if (Array.isArray(args.message_ids) && args.message_ids.length > 0) {
		return {
			type: "ids",
			ids: [...new Set(args.message_ids.map((value) => boundedInteger(value, "message_ids", -1, 1)))],
		}
	}
	const from = boundedInteger(args.from_id, "from_id", -1, 1)
	const to = boundedInteger(args.to_id, "to_id", -1, 1)
	if (from < 0 || to < 0 || from > to) {
		throw new Error("Provide message_ids or an inclusive from_id/to_id range")
	}
	return { type: "range", from, to }
}

function boundedInteger(
	value: unknown,
	field: string,
	fallback: number,
	minimum: number,
	maximum = Number.MAX_SAFE_INTEGER,
) {
	if (value === undefined) return fallback
	if (typeof value !== "number" || !Number.isSafeInteger(value) || value < minimum || value > maximum) {
		throw new Error(`${field} must be an integer between ${minimum} and ${maximum}`)
	}
	return value
}
