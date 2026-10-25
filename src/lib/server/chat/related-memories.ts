import { createHash } from "node:crypto"
import { normalizeContent, stripToolTraceBlocks, reasoningSegments, runtimeJson } from "@clara/shared"
import type { FileChatMessage } from "./markdown"
import type OpenAI from "openai"

export interface RelatedMemory {
	id: string
	score: number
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
