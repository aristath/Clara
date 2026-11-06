import { conversationApplication } from "./application-engine.ts"
import { conversationQuery } from "./conversation-engine.ts"
import type { Settings } from "$lib/types/settings"
import { chatStore, type FileChatStore } from "./file-store"
import { formatLocalDateTime, type MessageContent } from "@clara/shared"
import { llmString } from "../llm/strings"

export interface PreviousChatSearchResult {
	messageId: number
	sessionId: string
	sessionName: string
	createdAt: number
	role: string
	attachments: ReturnType<typeof messageAttachmentReferences>
	score: number
	snippet: string
}
export function messageAttachmentReferences(content: MessageContent) {
	return content.parts
		.filter((part) => part.type === "image" || part.type === "audio" || part.type === "video")
		.map((part) => ({ type: part.type, assetId: part.assetId, filename: part.filename, mimeType: part.mimeType }))
}
/** Shared conversation projection; archival reasoning and operations require explicit opt-in. */
export function searchableMessageText(content: MessageContent, includeArchived = false, role = "assistant"): string {
	return conversationQuery({ op: "search-text", content, includeArchived, role })
}
export async function searchPreviousChats(
	_settings: Settings,
	query: string,
	options: { limit?: number; files?: FileChatStore; includeArchived?: boolean } = {},
): Promise<PreviousChatSearchResult[]> {
	if (!conversationQuery<boolean>({ op: "search-has-words", query })) return []
	const limit = options.limit
	return conversationApplication("search", {
		directory: (options.files ?? chatStore()).directory,
		query,
		options: {
			limit: typeof limit === "number" && !Number.isFinite(limit) ? String(limit) : limit,
			includeArchived: options.includeArchived,
		},
	})
}

export function formatPreviousChatResults(results: PreviousChatSearchResult[]): string {
	if (!results.length) return llmString("tool_results.previous_chats.none")
	const parts = results.map((result, index) => {
		const date = formatLocalDateTime(result.createdAt)
		return (
			`Speaker: ${result.role}\n` +
			llmString("tool_results.previous_chats.item", {
				index: index + 1,
				date,
				session_name: result.sessionName,
				message_id: result.messageId,
				session_id: result.sessionId,
				score: result.score.toFixed(3),
				snippet: result.snippet,
			})
		)
	})
	return [llmString("tool_results.previous_chats.heading"), "", ...parts].join("\n\n")
}
