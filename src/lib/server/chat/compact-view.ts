import { domainQuery } from "../core/domain-client.ts"
import { normalizeContent, type ChatCompactionSettings } from "../../../../apps/clara-ui/src/browser/index.js"
import { contextCall } from "./context-engine.ts"
import { conversationQuery } from "./conversation-engine.ts"
import { documentSnapshot, updateDocument } from "./document.ts"
import type { IncomingChatMessage } from "./messages"

export const COMPACT_VERSION = 4
export const COMPACTED_CONTEXT = Symbol("compacted-context")
export const CONTEXT_SEGMENTS = Symbol("context-segments")
export interface CompactSegment {
	type: "text" | "marker"
	text: string
}
export interface CompactRecord {
	version: number
	source: string
	recipe?: string
	messageId: number
	segments: CompactSegment[]
	methods: string[]
	createdAt: number
	retryAt?: number
}

function compactWordCounts(segments: CompactSegment[][]): number[] {
	const reply = domainQuery<number[]>({ domain: "chat-context", op: "word-counts", segments })
	if (reply.error !== undefined) throw new Error(reply.error)
	return reply.result
}
export function hasCompactableText(segments: CompactSegment[]): boolean {
	try {
		return contextCall("compactable", [compactWordCounts([segments])[0]])
	} catch (error) {
		console.warn("Compaction word boundaries unavailable; retaining original messages:", error)
		return false
	}
}
export function contextSource(message: IncomingChatMessage) {
	return { id: message.id, role: message.role, content: normalizeContent(message.content) }
}
export function compactionFingerprint(settings: ChatCompactionSettings): string {
	return contextCall("fingerprint", [settings])
}
export function compactSource(message: IncomingChatMessage): string {
	return compactSources([message])[0]
}
export function compactSources(messages: IncomingChatMessage[]): string[] {
	return messages.length
		? conversationQuery({ op: "context-sources", version: COMPACT_VERSION, messages: messages.map(contextSource) })
		: []
}
export function compactSegments(message: IncomingChatMessage, retainResults = false): CompactSegment[] {
	return contextCall("compact-segments", [contextSource(message), retainResults])
}
export function readCompactRecord(
	directory: string,
	sessionId: string,
	message: IncomingChatMessage,
	recipe?: string,
): CompactRecord | null {
	if (!message.id) return null
	try {
		const record = documentSnapshot(directory, sessionId)?.messages.find((m) => m.id === message.id)?.compact
		return contextCall("compact-read", [record, contextSource(message), recipe])
	} catch {
		return null
	}
}
export function writeCompactRecord(directory: string, sessionId: string, record: CompactRecord): void {
	updateDocument(directory, sessionId, (chat) => {
		const message = chat.messages.find((message) => message.id === record.messageId)
		if (message && record.source === compactSource(message)) message.compact = record
	})
}
export function cleanCompactOutput(output: string): string {
	return contextCall("clean-compact", [output])
}
