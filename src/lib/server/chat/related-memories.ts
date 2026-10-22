import { isInternalSessionMetadata, isInnerThoughtMetadata } from "./internal-sessions.ts"
import { createHash } from "node:crypto"
import { normalizeContent, stripToolTraceBlocks, reasoningSegments, runtimeJson } from "@clara/shared"
import type { FileChatMessage, MarkdownChat } from "./markdown"
import type OpenAI from "openai"

export interface RelatedMemory {
	id: string
	score: number
}
export interface MemoryAssociation {
	source: string
	status: "pending" | "complete" | "failed"
	items: RelatedMemory[]
	/** Threshold used when these candidates were retrieved. */
	minScore?: number
	scope?: string
	retryAt?: number
}
export interface Recollection extends RelatedMemory {
	content: string
}
export interface MemoryOmission {
	messageId: number
	memoryId: string
	reason: "context_window"
}

/** Only words spoken in the discussion, never runtime projections or tool payloads. */
export function recallText(message: Pick<FileChatMessage, "role" | "content">): string {
	return normalizeContent(message.content)
		.parts.flatMap((part) => {
			if (part.type !== "text") return []
			const visible =
				message.role === "assistant"
					? reasoningSegments(part.text, true)
							.filter((s) => s.type === "MESSAGE")
							.map((s) => s.body)
							.join("")
					: part.text
			return [stripToolTraceBlocks(visible)]
		})
		.join("\n")
		.trim()
}
export function recallSource(message: Pick<FileChatMessage, "role" | "content">): string {
	return createHash("sha256")
		.update(JSON.stringify([message.role, recallText(message)]))
		.digest("hex")
}

export function relatedMemories(chat: MarkdownChat): Record<string, MemoryAssociation> {
	const value = chat.metadata.meta.related_memories
	return value && typeof value === "object" && !Array.isArray(value)
		? (value as Record<string, MemoryAssociation>)
		: {}
}

/** Called only for new finalizations/edits; loading an archive never registers its history. */
export function registerMemoryRecall(chat: MarkdownChat, message: FileChatMessage): void {
	if (message.state !== "final" || message.kind === "summary") return
	// Internal user-role rows are scheduler/worker inputs, not words spoken by a person.
	if (
		message.role === "user" &&
		isInternalSessionMetadata(JSON.stringify(chat.metadata.meta)) &&
		!isInnerThoughtMetadata(JSON.stringify(chat.metadata.meta))
	)
		return
	const entries = relatedMemories(chat)
	const source = recallSource(message)
	if (entries[message.id]?.source === source) return
	chat.metadata.meta.related_memories = { ...entries, [message.id]: { source, status: "pending", items: [] } }
}

/** Association changes never change message content or its compaction hash. */
export function pruneRelatedMemories(chat: MarkdownChat): void {
	const entries = relatedMemories(chat)
	const messages = new Map(chat.messages.map((message) => [String(message.id), message]))
	for (const [id, entry] of Object.entries(entries)) {
		const message = messages.get(id)
		if (message?.state !== "final" || message.kind === "summary") delete entries[id]
		else if (entry.source !== recallSource(message)) {
			entries[id] = { source: recallSource(message), status: "pending", items: [] }
		}
	}
	if (!Object.keys(entries).length) delete chat.metadata.meta.related_memories
}

const RECOLLECTION = Symbol("recollection")
type RecollectionMessage = OpenAI.Chat.ChatCompletionMessageParam & {
	[RECOLLECTION]?: { messageId: number; memoryId: string }
}
export function isRecollection(message: OpenAI.Chat.ChatCompletionMessageParam): boolean {
	return (
		!!(message as RecollectionMessage)[RECOLLECTION] ||
		((message.role === "system" || message.role === "user") && message.name === "recalled_memory")
	)
}
export function recollectionMessage(messageId: number, memory: Recollection): RecollectionMessage {
	return {
		role: "system",
		name: "recalled_memory",
		content: `<clara_recollection>\n${runtimeJson({ kind: "recollection", after_message: messageId, memory_id: memory.id, relevance: memory.score, memory: memory.content })}\n</clara_recollection>`,
		[RECOLLECTION]: { messageId, memoryId: memory.id },
	}
}

export function recollectionReference(message: OpenAI.Chat.ChatCompletionMessageParam) {
	return (message as RecollectionMessage)[RECOLLECTION]
}
