import { chatStore, type FileChatStore } from "./file-store.ts"
import { isInternalSessionMetadata } from "./internal-sessions.ts"
import { sessionIsPrivate } from "./privacy.ts"
import { SYSTEM_NOTIFICATIONS_SESSION_ID } from "../notifications/constants.ts"
import { formatLocalDateTime } from "@clara/shared"
import { displayText, parseStoredContent } from "../../types/chat.ts"

const DEFAULT_LIMIT = 4
const DEFAULT_WINDOW_MESSAGES = 16
const DEFAULT_OLDER_THAN_MINUTES = 45
const DEFAULT_MAX_TRANSCRIPT_CHARS = 9000

interface ReviewMessageRow {
	id: number
	session_id: string
	role: "user" | "assistant"
	content: string
	created_at: number
}

export interface ChatMemoryReviewCandidate {
	session_id: string
	session_name: string
	from_message_id: number
	through_message_id: number
	message_count: number
	transcript: string
}

export interface ListReviewCandidateOptions {
	limit?: number
	windowMessages?: number
	olderThanMinutes?: number
	maxTranscriptChars?: number
	files?: FileChatStore
	now?: number
}

export function listChatMemoryReviewCandidates(options: ListReviewCandidateOptions = {}): ChatMemoryReviewCandidate[] {
	const files = options.files ?? chatStore()
	const limit = clampInt(options.limit ?? DEFAULT_LIMIT, 1, 20)
	const windowMessages = clampInt(options.windowMessages ?? DEFAULT_WINDOW_MESSAGES, 2, 80)
	const maxTranscriptChars = clampInt(options.maxTranscriptChars ?? DEFAULT_MAX_TRANSCRIPT_CHARS, 1000, 50_000)
	const olderThanMinutes = clampInt(options.olderThanMinutes ?? DEFAULT_OLDER_THAN_MINUTES, 1, 60 * 24 * 30)
	const cutoff = (options.now ?? Date.now()) - olderThanMinutes * 60_000

	const sessions = files
		.list()
		.filter(
			(chat) =>
				chat.metadata.id !== SYSTEM_NOTIFICATIONS_SESSION_ID &&
				!isInternalSessionMetadata(JSON.stringify(chat.metadata.meta)) &&
				!sessionIsPrivate({ meta: JSON.stringify(chat.metadata.meta) }),
		)
		.map((chat) => ({
			id: chat.metadata.id,
			name: chat.metadata.name,
			reviewed_through_id: Number(chat.metadata.meta.memory_review_through_id ?? 0),
			messages: chat.messages,
		}))
		.sort(
			(a, b) =>
				(a.messages.find((m) => m.id > a.reviewed_through_id)?.id ?? Infinity) -
				(b.messages.find((m) => m.id > b.reviewed_through_id)?.id ?? Infinity),
		)
	const candidates: ChatMemoryReviewCandidate[] = []
	for (const session of sessions) {
		if (candidates.length >= limit) break
		const messages = session.messages
			.filter(
				(m) =>
					m.id > session.reviewed_through_id &&
					m.created_at < cutoff &&
					m.kind !== "summary" &&
					m.state === "final",
			)
			.slice(0, windowMessages)
			.map((m) => ({ ...m, content: JSON.stringify(m.content) }))
		if (!messages.length) continue
		const transcript = formatTranscript(messages, maxTranscriptChars)
		if (!transcript) continue
		candidates.push({
			session_id: session.id,
			session_name: session.name,
			from_message_id: messages[0].id,
			through_message_id: messages[messages.length - 1].id,
			message_count: messages.length,
			transcript,
		})
	}
	return candidates
}

export function markChatMemoryReviewed(
	sessionId: string,
	throughMessageId: number,
	options: { files?: FileChatStore; now?: number } = {},
): void {
	const cleanSessionId = sessionId.trim()
	if (!cleanSessionId) throw new Error("session_id is required")
	const id = Math.max(0, Math.floor(throughMessageId))
	if (!Number.isFinite(id) || id <= 0) throw new Error("through_message_id must be a positive number")
	const files = options.files ?? chatStore()
	files.update(cleanSessionId, (chat) => {
		chat.metadata.meta.memory_review_through_id = Math.max(
			Number(chat.metadata.meta.memory_review_through_id ?? 0),
			id,
		)
		chat.metadata.meta.memory_review_at = options.now ?? Date.now()
	})
}

function formatTranscript(messages: ReviewMessageRow[], maxChars: number): string {
	const lines: string[] = []
	let used = 0
	for (const message of messages) {
		const text = normalizeText(displayText(parseStoredContent(message.content)))
		if (!text) continue
		const prefix = `[${message.id} ${formatLocalDateTime(message.created_at)} ${message.role}] `
		const remaining = maxChars - used - prefix.length
		if (remaining <= 0) break
		const clipped = truncate(text, remaining)
		const line = `${prefix}${clipped}`
		lines.push(line)
		used += line.length + 1
		if (used >= maxChars) break
	}
	return lines.join("\n")
}

function normalizeText(text: string): string {
	return text.replace(/\s+/g, " ").trim()
}

function truncate(text: string, max: number): string {
	if (text.length <= max) return text
	return `${text.slice(0, Math.max(0, max - 1)).trim()}…`
}

function clampInt(value: number, min: number, max: number): number {
	if (!Number.isFinite(value)) return min
	return Math.max(min, Math.min(max, Math.floor(value)))
}
