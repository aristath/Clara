import { formatPreviousChatResults, searchPreviousChats } from "../chat/search"
import { loadSettings } from "../core/settings"
import { optionalFiniteNumberArg, optionalBooleanArg, requiredStringArg, type BuiltinTool } from "./types"
import type { ToolContext, ToolResult } from "./types"
import { chatStore, type FileChatStore } from "../chat/file-store"
import { sessionIsLocked } from "../chat/privacy"
import { searchableMessageText, messageAttachmentReferences } from "../chat/search"
import { startConversation } from "../chat/start-conversation"
import { nextChatMessage } from "../chat/message-reader"

export const chatTools: BuiltinTool[] = [
	{
		name: "next_chat_message",
		definition: {
			type: "function",
			function: {
				name: "next_chat_message",
				description: "",
				parameters: {
					type: "object",
					additionalProperties: false,
					properties: {
						session_id: { type: "string", description: "" },
						restart: { type: "boolean", description: "" },
					},
				},
			},
		},
		execute: (args, ctx) => nextChatMessage(args, ctx),
	},
	{
		name: "create_chat",
		definition: {
			type: "function",
			function: {
				name: "create_chat",
				description: "",
				parameters: {
					type: "object",
					additionalProperties: false,
					properties: {
						title: { type: "string", description: "" },
						message: { type: "string", description: "" },
					},
					required: ["title", "message"],
				},
			},
		},
		execute: (args, ctx) => {
			const title = requiredStringArg(args.title, "title").trim()
			const message = requiredStringArg(args.message, "message").trim()
			if (title.length > 160) throw new Error("title must not exceed 160 characters")
			if (message.length > 8000) throw new Error("message must not exceed 8000 characters")
			const data = startConversation({
				title,
				message,
				invocationId: ctx?.invocationId,
			})
			return {
				ok: true,
				text: "Chat saved with your opening message and available in the web UI.",
				data,
			}
		},
	},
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
						include_archived: {
							type: "boolean",
							description: "Include archived reasoning and tool traces. Defaults to false.",
						},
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
		execute: async ({ query, limit, include_archived }) => {
			const text = requiredStringArg(query, "query").trim()
			const settings = await loadSettings()
			const results = await searchPreviousChats(settings, text, {
				limit: optionalFiniteNumberArg(limit, "limit"),
				includeArchived: optionalBooleanArg(include_archived, "include_archived"),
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
						include_archived: {
							type: "boolean",
							description: "Include archived reasoning and tool traces. Defaults to false.",
						},
						session_id: { type: "string", description: "" },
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

export function readChatMessages(
	args: Record<string, unknown>,
	ctx: ToolContext = {},
	files: FileChatStore = chatStore(),
): ToolResult {
	const includeArchived = optionalBooleanArg(args.include_archived, "include_archived") ?? false
	const activeSessionId = ctx.sessionId?.trim()
	if (!activeSessionId) throw new Error("read_chat_messages requires an active chat session")
	const sessionId =
		typeof args.session_id === "string" && args.session_id.trim() ? args.session_id.trim() : activeSessionId
	const session = files.session(sessionId)
	if (!session) throw new Error("Conversation not found")
	if (sessionIsLocked(session, files.userId, files)) throw new Error("Session is locked")
	if (args.summary_id !== undefined)
		throw new Error("Automatic summaries are retired; read the original Markdown conversation")
	const selection = requestedMessageSelection(args)
	const allRows = files.messages(sessionId)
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
			.map(
				(row) =>
					`Message #${row.id} (${row.role}): ${searchableMessageText(row.content, includeArchived, row.role)}`,
			)
			.join("\n\n"),
		data: {
			messages: rows.map((row) => ({
				sessionId,
				messageId: row.id,
				role: row.role,
				createdAt: row.created_at,
				attachments: messageAttachmentReferences(row.content),
			})),
			messageIds: rows.map((row) => row.id),
			count: rows.length,
			sessionId,
		},
	}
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
