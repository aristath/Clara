import { createHash } from "node:crypto"
import {
	normalizeContent,
	inlineActionData,
	runtimeJson,
	type MessagePart,
	type ToolCallPart,
	type ToolResultPart,
} from "@clara/shared"
import { reasoningSegments } from "./reasoning-text.ts"
import { documentSnapshot, updateDocument } from "./document.ts"
import type { IncomingChatMessage } from "./messages"
import { DEFAULT_CHAT_COMPACTION, type ChatCompactionSettings } from "@clara/shared"
import { actionSummary } from "./action-summary.ts"
import { resolvedFailures } from "./resolved-failures.ts"

export const COMPACT_VERSION = 4
export const COMPACTED_CONTEXT = Symbol("compacted-context")
export const CONTEXT_SEGMENTS = Symbol("context-segments")
export interface CompactSegment {
	type: "text" | "marker"
	text: string
}
const wordSegmenter = new Intl.Segmenter(undefined, { granularity: "word" })

/** Count visible words, including Greek, without treating reasoning or tool data as prose. */
export function hasCompactableText(segments: CompactSegment[]): boolean {
	let words = 0
	for (const segment of segments) {
		if (segment.type !== "text") continue
		for (const word of wordSegmenter.segment(segment.text)) {
			if (word.isWordLike && ++words >= 50) return true
		}
	}
	return false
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

/** Window changes reuse summaries; model or prompt changes require new derived text. */
export function compactionFingerprint(settings: ChatCompactionSettings): string {
	return createHash("sha256")
		.update(JSON.stringify([settings.model, settings.prompt]))
		.digest("hex")
}

/** Hash only context-bearing source fields; reactions and title changes do not trigger inference. */
export function compactSource(message: IncomingChatMessage): string {
	return createHash("sha256")
		.update(JSON.stringify([COMPACT_VERSION, message.role, normalizeContent(message.content)]))
		.digest("hex")
}

function toolMarker(
	part: ToolCallPart | ToolResultPart,
	parts: MessagePart[],
	options: { messageId?: number; retainResult?: boolean },
): string {
	if (part.type === "tool_result") return actionSummary(part, parts, options)
	if (part.shortcode) return inlineActionData(part, parts)
	return runtimeJson({ kind: "tool_call", name: part.name, call_id: part.id })
}

/** Structural removal never passes reasoning, tool payloads, or metadata to the compressor. */
export function compactSegments(message: IncomingChatMessage, retainResults = false): CompactSegment[] {
	const segments: CompactSegment[] = []
	const push = (type: CompactSegment["type"], text: string) => {
		if (!text.trim()) return
		const last = segments.at(-1)
		if (type === "text" && last?.type === "text") last.text += text
		else segments.push({ type, text })
	}
	const parts = normalizeContent(message.content).parts
	const outcome = (call: ToolCallPart) =>
		parts
			.filter(
				(other): other is ToolResultPart =>
					other.type === "tool_result" && (other.id === call.id || other.shortcode?.callId === call.id),
			)
			.at(-1)
	for (const part of parts) {
		if (part.type === "text") {
			// User examples of <think> remain literal; only assistant reasoning is structural.
			for (const segment of message.role === "assistant"
				? reasoningSegments(part.text, true)
				: [{ type: "MESSAGE", body: part.text }]) {
				if (segment.type !== "REASONING") {
					// Historical transcripts can contain inline tool traces instead of structured parts.
					const pattern =
						message.role === "assistant"
							? /<!-- clara-tool-trace:start -->[\s\S]*?<!-- clara-tool-trace:end -->|\[calling tools:[^\]]+\]/g
							: /(?!)/g
					let offset = 0
					for (const match of segment.body.matchAll(pattern)) {
						push("text", segment.body.slice(offset, match.index))
						const name = /Tool (?:call|result):\s*`([^`]+)`/.exec(match[0])?.[1]
						push(
							"marker",
							runtimeJson({
								kind: match[0].includes("Tool result:") ? "tool_result" : "tool_call",
								...(name ? { name } : {}),
								omitted: true,
							}),
						)
						offset = match.index + match[0].length
					}
					push("text", segment.body.slice(offset))
				}
			}
		} else if (part.type === "tool_call" || part.type === "tool_result") {
			if (part.type === "tool_call") {
				const result = outcome(part)
				push(
					"marker",
					toolMarker(result ?? part, parts, { messageId: message.id, retainResult: retainResults }),
				)
			} else if (
				!parts.some(
					(other) =>
						other.type === "tool_call" && (other.id === part.id || part.shortcode?.callId === other.id),
				)
			)
				push("marker", toolMarker(part, parts, { messageId: message.id, retainResult: retainResults }))
		} else if (part.type === "external_context") {
			push(
				"marker",
				runtimeJson({
					kind: "external_context",
					label: part.label,
					uri: part.uri,
					source: part.source,
					omitted: true,
				}),
			)
		} else {
			push(
				"marker",
				runtimeJson({ kind: "attachment", type: part.type, asset_id: part.assetId, filename: part.filename }),
			)
			if (part.type === "audio" && part.transcript) push("text", part.transcript)
		}
	}
	return segments
}

/** Recent history retains result data; older history keeps explicit source references. */
function recentContextMessage(message: IncomingChatMessage, retainResults: boolean): IncomingChatMessage {
	// Only native vision/external inputs need materialization. Audio references and
	// transcripts already live in the structural segments; projecting them again duplicates speech.
	const segments = compactSegments(message, retainResults)
	const sourceParts = normalizeContent(message.content).parts
	if (
		!segments.some((s) => s.type === "marker") &&
		sourceParts.every((part) => part.type === "text") &&
		segments.map((segment) => segment.text).join("") ===
			sourceParts.map((part) => (part.type === "text" ? part.text : "")).join("")
	)
		return message
	return {
		...message,
		[COMPACTED_CONTEXT]: !retainResults && segments.some((segment) => segment.type === "marker") ? true : undefined,
		[CONTEXT_SEGMENTS]: segments,
		content: {
			version: 2,
			parts: normalizeContent(message.content).parts.filter(
				(p) => p.type === "image" || p.type === "video" || p.type === "external_context",
			),
		},
	}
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
		if (
			record?.version !== COMPACT_VERSION ||
			record.source !== compactSource(message) ||
			record.messageId !== message.id ||
			(recipe !== undefined && record.recipe !== recipe) ||
			!Array.isArray(record.segments) ||
			!record.segments.every((s) => (s.type === "text" || s.type === "marker") && typeof s.text === "string")
		)
			return null
		return { ...record, segments: refreshOperationalSegments(record.segments, message) }
	} catch {
		// Derived data is disposable. A malformed record must never hide the source conversation.
		return null
	}
}

/** Refresh machine facts from the source without asking the compactor to summarize them again. */
function refreshOperationalSegments(segments: CompactSegment[], message: IncomingChatMessage): CompactSegment[] {
	const key = (text: string) => {
		try {
			const value = JSON.parse(text) as Record<string, unknown>
			if (value.kind === "reasoning") return undefined
			return typeof value.call_id === "string" ? `call:${value.call_id}` : JSON.stringify(value)
		} catch {
			// Older annotations used prose markers. Their call references still identify the same facts.
			const id = /call_id="([^"]+)"/.exec(text)?.[1]
			return id ? `call:${id}` : undefined
		}
	}
	const fresh = new Map(
		compactSegments(message)
			.filter((segment) => segment.type === "marker")
			.map((segment) => [key(segment.text), segment]),
	)
	const seen = new Set<string>()
	const refreshed = segments.flatMap((segment) => {
		if (segment.type !== "marker") return [segment]
		const identity = key(segment.text)
		if (!identity || seen.has(identity)) return []
		seen.add(identity)
		return fresh.has(identity) ? [fresh.get(identity)!] : []
	})
	// Unmatched old media annotations may use another spelling; never lose their current facts.
	return [
		...refreshed,
		...[...fresh].flatMap(([identity, segment]) => (identity && !seen.has(identity) ? [segment] : [])),
	]
}

export function writeCompactRecord(directory: string, sessionId: string, record: CompactRecord): void {
	updateDocument(directory, sessionId, (chat) => {
		const message = chat.messages.find((message) => message.id === record.messageId)
		if (message && record.source === compactSource(message)) message.compact = record
	})
}

/** Per-transcript-message selection happens before any native tool expansion or budget selection. */
export function compactContextMessages(
	messages: IncomingChatMessage[],
	directory: string,
	sessionId: string,
	recentMessages = DEFAULT_CHAT_COMPACTION.recentMessages,
	recipe?: string,
): IncomingChatMessage[] {
	const resolved = resolvedFailures(messages)
	return messages.map((message, index) => {
		if (index >= messages.length - recentMessages) return recentContextMessage(message, true)
		const originalSegments = compactSegments(message)
		const record = hasCompactableText(originalSegments)
			? readCompactRecord(directory, sessionId, message, recipe)
			: null
		const prose = (segments: CompactSegment[]) =>
			segments
				.filter((s) => s.type === "text")
				.map((s) => s.text)
				.join("\n")
		if (!record || prose(record.segments) === prose(originalSegments)) {
			const projected = recentContextMessage(message, false)
			if (!projected[CONTEXT_SEGMENTS]) return projected
			return {
				...projected,
				[CONTEXT_SEGMENTS]: projected[CONTEXT_SEGMENTS].filter(
					(segment) =>
						segment.type !== "marker" ||
						!resolved.has((JSON.parse(segment.text) as { call_id?: string }).call_id ?? ""),
				),
			}
		}
		const segments = record.segments.filter(
			(segment) =>
				segment.type !== "marker" ||
				!resolved.has((JSON.parse(segment.text) as { call_id?: string }).call_id ?? ""),
		)
		return {
			...message,
			[COMPACTED_CONTEXT]: true,
			[CONTEXT_SEGMENTS]: segments,
			content: segments
				.filter((s) => s.type === "text")
				.map((s) => s.text)
				.join("\n"),
		}
	})
}

/** Model output must never import its own reasoning. */
export function cleanCompactOutput(output: string): string {
	let text = reasoningSegments(output, true)
		.filter((s) => s.type === "MESSAGE")
		.map((s) => s.body)
		.join("")
		.trim()
		.replace(
			/^(?:here(?:'s| is) (?:an? |the )?(?:even )?(?:shorter|shortened|compressed|compacted|concise|revised)(?: version| message| text)?|(?:shorter|shortened|compressed|compacted|revised)(?: version| message| text))\s*:\s*/i,
			"",
		)
	if (/^```(?:text|markdown)?\s*\n[\s\S]*\n```$/.test(text)) text = text.replace(/^```[^\n]*\n|\n```$/g, "").trim()
	if (/^(["“])[\s\S]*["”]$/.test(text)) text = text.slice(1, -1).trim()
	return text
}
