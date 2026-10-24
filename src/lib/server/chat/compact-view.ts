import { createHash } from "node:crypto"
import { existsSync, readdirSync, rmSync } from "node:fs"
import { join } from "node:path"
import {
	normalizeContent,
	inlineActionData,
	runtimeJson,
	stripToolTraceBlocks,
	type MessagePart,
	type ToolCallPart,
	type ToolResultPart,
} from "@clara/shared"
import { reasoningSegments } from "./reasoning-text.ts"
import { readChatRecord, writeChatRecord, assertChatDirectory } from "./file-records.ts"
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

function toolMarker(part: ToolCallPart | ToolResultPart, parts: MessagePart[]): string {
	if (part.type === "tool_result") return actionSummary(part, parts)
	if (part.shortcode) return inlineActionData(part, parts)
	return runtimeJson({ kind: "tool_call", name: part.name, call_id: part.id })
}

/** Structural removal never passes reasoning, tool payloads, or metadata to the compressor. */
export function compactSegments(message: IncomingChatMessage): CompactSegment[] {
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
				push("marker", toolMarker(result ?? part, parts))
			} else if (
				!parts.some(
					(other) =>
						other.type === "tool_call" && (other.id === part.id || part.shortcode?.callId === other.id),
				)
			)
				push("marker", toolMarker(part, parts))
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

/** Recent history retains visible wording and media, while completed traces become retrieval markers. */
function recentContextMessage(message: IncomingChatMessage): IncomingChatMessage {
	// Only native vision/external inputs need materialization. Audio/video references and
	// transcripts already live in the structural segments; projecting them again duplicates speech.
	const segments = compactSegments(message)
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
		[COMPACTED_CONTEXT]: true,
		[CONTEXT_SEGMENTS]: segments,
		content: {
			version: 2,
			parts: normalizeContent(message.content).parts.filter(
				(p) => p.type === "image" || p.type === "external_context",
			),
		},
	}
}

export function compactRecordPath(directory: string, sessionId: string, messageId?: number): string {
	if (!/^[a-zA-Z0-9_-]{1,180}$/.test(sessionId)) throw new Error("Invalid compact conversation ID")
	if (messageId !== undefined && (!Number.isSafeInteger(messageId) || messageId < 1))
		throw new Error("Invalid compact message ID")
	return join(directory, ".compact", sessionId, ...(messageId === undefined ? [] : [`${messageId}.json`]))
}

export function readCompactRecord(
	directory: string,
	sessionId: string,
	message: IncomingChatMessage,
	recipe?: string,
): CompactRecord | null {
	if (!message.id) return null
	try {
		let record = readChatRecord<CompactRecord>(compactRecordPath(directory, sessionId, message.id))
		if (
			record?.version === 3 &&
			record.messageId === message.id &&
			record.source ===
				createHash("sha256")
					.update(JSON.stringify([3, message.role, normalizeContent(message.content)]))
					.digest("hex") &&
			Array.isArray(record.segments)
		) {
			if (
				record.segments.every((s) => (s.type === "text" || s.type === "marker") && typeof s.text === "string")
			) {
				record = {
					...record,
					version: COMPACT_VERSION,
					source: compactSource(message),
				}
			}
		}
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
	writeChatRecord(compactRecordPath(directory, sessionId, record.messageId), record)
}

/** Remove deleted/edited source copies synchronously, including while the worker is stopped. */
export function pruneCompactRecords(directory: string, sessionId: string, messages: IncomingChatMessage[]): void {
	const path = compactRecordPath(directory, sessionId)
	assertChatDirectory(path)
	if (!existsSync(path)) return
	const byId = new Map(messages.map((message) => [message.id, message]))
	for (const filename of readdirSync(path)) {
		if (!/^\d+\.json$/.test(filename)) continue
		const message = byId.get(Number(filename.slice(0, -5)))
		if (!message || !readCompactRecord(directory, sessionId, message)) rmSync(join(path, filename), { force: true })
	}
}

/** Canonical writes invalidate changed IDs only, without scanning derived records on every turn. */
export function invalidateCompactRecords(
	directory: string,
	sessionId: string,
	previous: IncomingChatMessage[],
	current: IncomingChatMessage[],
): void {
	const byId = new Map(current.map((message) => [message.id, message]))
	const directoryPath = compactRecordPath(directory, sessionId)
	assertChatDirectory(directoryPath)
	if (!existsSync(directoryPath)) return
	for (const old of previous) {
		const next = byId.get(old.id)
		if (next && compactSource(old) === compactSource(next)) continue
		if (old.id) rmSync(compactRecordPath(directory, sessionId, old.id), { force: true })
	}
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
		if (index >= messages.length - recentMessages) return recentContextMessage(message)
		const record = readCompactRecord(directory, sessionId, message, recipe)
		if (!record) {
			const projected = recentContextMessage(message)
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

/** Model output must never import its own reasoning or legacy tool traces. */
export function cleanCompactOutput(output: string): string {
	let text = reasoningSegments(output, true)
		.filter((s) => s.type === "MESSAGE")
		.map((s) => s.body)
		.join("")
		.trim()
	text = stripToolTraceBlocks(text)
	text = text.replace(
		/^(?:here(?:'s| is) (?:an? |the )?(?:even )?(?:shorter|shortened|compressed|compacted|concise|revised)(?: version| message| text)?|(?:shorter|shortened|compressed|compacted|revised)(?: version| message| text))\s*:\s*/i,
		"",
	)
	if (/^```(?:text|markdown)?\s*\n[\s\S]*\n```$/.test(text)) text = text.replace(/^```[^\n]*\n|\n```$/g, "").trim()
	if (/^(["“])[\s\S]*["”]$/.test(text)) text = text.slice(1, -1).trim()
	return text
}
