import { conversationQuery } from "./conversation-engine.ts"
import type { MessageContent, MessageRole } from "../../../../apps/clara-ui/src/browser/index.js"

export interface FileChatMessage {
	compact?: import("./compact-view.ts").CompactRecord
	actions?: Record<string, StoredAction>
	id: number
	session_id: string
	role: MessageRole
	content: MessageContent
	created_at: number
	state: "streaming" | "final"
	finalized_at?: number | null
	request_id?: string
	reaction?: string
	reaction_created_at?: number
	reaction_processed?: boolean
}

export interface FileChatMetadata {
	format: 2
	revision?: number
	id: string
	name: string
	name_source: string
	created_at: number
	updated_at: number
	agent_id: string | null
	archived_at: number | null
	meta: Record<string, unknown>
}

export interface StoredAction {
	meta: Record<string, unknown>
	payloads: Record<string, { revision: number; value: unknown }>
}

export interface ChatState {
	queue?: Record<string, unknown>
	followUp?: unknown
	read?: unknown
	reader?: unknown
	runs?: Record<string, unknown>
	checkpoints?: Record<string, unknown>
	results?: Record<string, unknown>
}

export interface MarkdownChat {
	state?: ChatState
	note?: string
	actions?: Record<string, StoredAction>
	metadata: FileChatMetadata
	messages: FileChatMessage[]
}

export interface MarkdownBlock {
	kind: string
	metadata: Record<string, unknown>
	body: string
	line: number
}

export function serializeAction(id: string, action: StoredAction): string {
	return conversationQuery({ op: "serialize-action", id, action })
}
export function parseAction(info: Record<string, unknown>, body: string): StoredAction {
	return conversationQuery({ op: "parse-action", info, body })
}
export function serializeMarkdownChat(chat: MarkdownChat): string {
	return conversationQuery({ op: "serialize", chat })
}
export function parseChatMetadata(text: string): FileChatMetadata {
	return conversationQuery({ op: "metadata", text })
}
export function selectedMessageDocument(text: string, id: number): string {
	return conversationQuery({ op: "selected", text, id })
}
export function markdownBlocks(text: string): MarkdownBlock[] {
	return conversationQuery({ op: "blocks", text })
}
export function parseMarkdownChat(text: string): MarkdownChat {
	return conversationQuery({ op: "parse", text })
}
