import { normalizeContent, DEFAULT_CHAT_COMPACTION, type ChatCompactionSettings } from "@clara/shared"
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

const wordSegmenter = new Intl.Segmenter(undefined, { granularity: "word" })
let wordThreshold: number | undefined
function compactWordThreshold(): number {
	return (wordThreshold ??= contextCall<number>("compact-word-threshold"))
}
/** ICU owns language-specific word boundaries; Go owns compaction policy. */
function compactWordCount(segments: CompactSegment[]): number {
	let count = 0
	const threshold = compactWordThreshold()
	for (const segment of segments)
		if (segment.type === "text")
			for (const word of wordSegmenter.segment(segment.text))
				if (word.isWordLike && ++count >= threshold) return count
	return count
}
export function hasCompactableText(segments: CompactSegment[]): boolean {
	return contextCall("compactable", [compactWordCount(segments)])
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
export function compactContextMessages(
	messages: IncomingChatMessage[],
	directory: string,
	sessionId: string,
	recentMessages = DEFAULT_CHAT_COMPACTION.recentMessages,
	recipe?: string,
): IncomingChatMessage[] {
	const sources = messages.map(contextSource)
	const segments = contextCall<CompactSegment[][]>("compact-segments-batch", [sources])
	const wordCounts = segments.map(compactWordCount)
	let records: (CompactRecord | null | undefined)[] = []
	if (wordCounts.some((n, i) => n >= compactWordThreshold() && !(i >= messages.length - recentMessages))) {
		try {
			const byId = new Map(
				documentSnapshot(directory, sessionId)?.messages.map((message) => [message.id, message.compact]),
			)
			records = messages.map((message) => byId.get(message.id!))
		} catch {
			/* Derived data can be rebuilt; the original history remains available. */
		}
	}
	const views = contextCall<
		{ unchanged?: boolean; segments?: CompactSegment[]; compacted?: boolean; content: unknown }[]
	>("compact-views", [sources, records, wordCounts, recentMessages, recipe])
	return views.map((view, index) =>
		view.unchanged
			? messages[index]
			: {
					...messages[index],
					[COMPACTED_CONTEXT]: view.compacted ? true : undefined,
					[CONTEXT_SEGMENTS]: view.segments,
					content: view.content,
				},
	)
}
export function cleanCompactOutput(output: string): string {
	return contextCall("clean-compact", [output])
}
