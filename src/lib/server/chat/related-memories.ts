import { contextCall } from "./context-engine.ts"
import { normalizeContent } from "../../../../apps/clara-ui/src/browser/index.js"
import type { FileChatMessage } from "./markdown"
import type OpenAI from "openai"

export interface RelatedMemory {
	id: string
	score: number | null
	reason?: "semantic" | "connection"
	origin_id?: string
	depth?: number
	path?: { from: string; to: string; type: string }[]
}
export interface Recollection extends RelatedMemory {
	hash?: string
	content: string
}
export interface MemoryOmission {
	messageId: number
	memoryId: string
	reason: "context_window"
}

/** Shared content normalization stays at the transport boundary. */
export function recallText(message: Pick<FileChatMessage, "role" | "content">): string {
	return contextCall("recall-text", [{ role: message.role, content: normalizeContent(message.content) }])
}
export function recallSource(message: Pick<FileChatMessage, "role" | "content">): string {
	return contextCall("recall-source", [{ role: message.role, content: normalizeContent(message.content) }])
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
export function tagRecollection(
	message: RecollectionMessage,
	reference: { messageId: number; memoryId: string },
): RecollectionMessage {
	message[RECOLLECTION] = reference
	return message
}
export function recollectionMessage(messageId: number, memory: Recollection): RecollectionMessage {
	return tagRecollection(contextCall("recollection", [messageId, memory]), { messageId, memoryId: memory.id })
}

export function recollectionReference(message: OpenAI.Chat.ChatCompletionMessageParam) {
	return (message as RecollectionMessage)[RECOLLECTION]
}
