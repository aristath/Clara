import { reasoningSegments } from "./reasoning-text"
import type { Settings } from "$lib/types/settings"
import { chatStore, type FileChatStore } from "./file-store"
import { sessionIsPrivate } from "./privacy"
import { parseWorkerSessionMetadata } from "./internal-sessions"
import { SYSTEM_NOTIFICATIONS_SESSION_ID } from "../notifications/constants"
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
	return content.parts
		.filter((part) => includeArchived || !["tool_call", "tool_result", "external_context"].includes(part.type))
		.map((part) =>
			part.type === "text"
				? includeArchived || role !== "assistant"
					? part.text
					: reasoningSegments(part.text, true)
							.filter((segment) => segment.type === "MESSAGE")
							.map((segment) => segment.body)
							.join("")
				: part.type === "tool_call"
					? `${part.name} ${JSON.stringify(part.args)}`
					: part.type === "tool_result"
						? `${part.name} ${part.result}`
						: part.type === "external_context"
							? `${part.label} ${part.text}`
							: `${part.filename} ${part.assetId}`,
		)
		.join("\n")
}
// eslint-disable-next-line @typescript-eslint/require-await -- Callers retain the asynchronous operation contract.
export async function searchPreviousChats(
	_settings: Settings,
	query: string,
	options: { limit?: number; files?: FileChatStore; includeArchived?: boolean } = {},
): Promise<PreviousChatSearchResult[]> {
	const words = [...new Set(query.toLocaleLowerCase().match(/[\p{L}\p{N}_-]+/gu) ?? [])]
	if (!words.length) return []
	const results: PreviousChatSearchResult[] = []
	for (const chat of (options.files ?? chatStore()).list()) {
		const meta = JSON.stringify(chat.metadata.meta)
		if (
			chat.metadata.id === SYSTEM_NOTIFICATIONS_SESSION_ID ||
			sessionIsPrivate({ meta }) ||
			parseWorkerSessionMetadata(meta)
		)
			continue
		for (const message of chat.messages) {
			if (message.state !== "final" || message.kind === "summary") continue
			const text = searchableMessageText(message.content, options.includeArchived, message.role),
				lower = text.toLocaleLowerCase()
			const matches = words.filter((word) => lower.includes(word))
			if (!matches.length) continue
			const start = Math.max(0, Math.min(...matches.map((word) => lower.indexOf(word))) - 160)
			results.push({
				messageId: message.id,
				sessionId: chat.metadata.id,
				sessionName: chat.metadata.name,
				createdAt: message.created_at,
				role: message.role,
				attachments: messageAttachmentReferences(message.content),
				score: matches.length / words.length,
				snippet: text.slice(start, start + 1200),
			})
		}
	}
	return results
		.sort((a, b) => b.score - a.score || b.createdAt - a.createdAt || b.messageId - a.messageId)
		.slice(0, Math.max(1, Math.min(20, Math.floor(options.limit ?? 5))))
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
