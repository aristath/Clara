import { conversationApplication } from "./application-engine.ts"
import { conversationQuery } from "./conversation-engine.ts"
import type { Settings } from "$lib/types/settings"
import { chatStore, type FileChatStore } from "./file-store"
import type { MessageContent } from "../../../../apps/clara-ui/src/browser/index.js"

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
