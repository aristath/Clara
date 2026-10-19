import { createHash } from "node:crypto"
import { existsSync, readdirSync, rmSync } from "node:fs"
import { join } from "node:path"
import {
	normalizeContent,
	shortcodeLabel,
	shortcodeReceipt,
	stripToolTraceBlocks,
	type MessagePart,
	type ToolCallPart,
	type ToolResultPart,
} from "@clara/shared"
import { reasoningSegments } from "./reasoning-text.ts"
import { readChatRecord, writeChatRecord, assertChatDirectory } from "./file-records.ts"
import type { IncomingChatMessage } from "./messages"
import { DEFAULT_CHAT_COMPACTION, type ChatCompactionSettings } from "@clara/shared"

export const COMPACT_VERSION = 3
export const COMPACTED_CONTEXT = Symbol("compacted-context")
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
	if (part.type === "tool_call" && part.shortcode)
		return `[SHORTCODE <${part.shortcode.name}>; call_id=${JSON.stringify(part.id)}]`
	const receipt = part.type === "tool_result" ? shortcodeReceipt(part, parts) : null
	if (receipt)
		return `[${shortcodeLabel(receipt)}; call_id=${JSON.stringify(receipt.callId)}${receipt.jobId ? `; job_id=${JSON.stringify(receipt.jobId)}` : ""}]`
	return `[TOOL ${part.type === "tool_call" ? "CALL" : "RESULT"} COMPACTED: ${part.name}; call_id=${JSON.stringify(part.id)}]`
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
	for (const part of parts) {
		if (part.type === "text") {
			// User examples of <think> remain literal; only assistant reasoning is structural.
			for (const segment of message.role === "assistant"
				? reasoningSegments(part.text, true)
				: [{ type: "MESSAGE", body: part.text }]) {
				if (segment.type === "REASONING") push("marker", "[REASONING COMPACTED]")
				else {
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
							`[TOOL ${match[0].includes("Tool result:") ? "RESULT" : "CALL"} COMPACTED${name ? `: ${name}` : ""}]`,
						)
						offset = match.index + match[0].length
					}
					push("text", segment.body.slice(offset))
				}
			}
		} else if (part.type === "tool_call" || part.type === "tool_result") {
			push("marker", toolMarker(part, parts))
		} else if (part.type === "external_context") {
			push(
				"marker",
				`[EXTERNAL CONTEXT COMPACTED: ${JSON.stringify({ label: part.label, uri: part.uri, source: part.source })}]`,
			)
		} else {
			push(
				"marker",
				`[${part.type.toUpperCase()} ATTACHMENT: ${JSON.stringify({ asset_id: part.assetId, filename: part.filename })}]`,
			)
			if (part.type === "audio" && part.transcript) push("text", part.transcript)
		}
	}
	return segments
}

/** Recent history retains visible wording and media, while completed traces become retrieval markers. */
function recentContextMessage(message: IncomingChatMessage): IncomingChatMessage {
	const content = normalizeContent(message.content)
	let changed = false
	const parts = content.parts.map((part): MessagePart => {
		if (part.type === "tool_call" || part.type === "tool_result") {
			changed = true
			return { type: "text", text: `\n${toolMarker(part, content.parts)}\n` }
		}
		if (part.type === "text") {
			const segments = compactSegments({ ...message, content: { version: 2, parts: [part] } })
			if (segments.some((s) => s.type === "marker")) {
				changed = true
				return { ...part, text: segments.map((s) => s.text).join("\n") }
			}
		}
		return part
	})
	return changed ? { ...message, [COMPACTED_CONTEXT]: true, content: { ...content, parts } } : message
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
		const record = readChatRecord<CompactRecord>(compactRecordPath(directory, sessionId, message.id))
		if (
			record?.version !== COMPACT_VERSION ||
			record.source !== compactSource(message) ||
			record.messageId !== message.id ||
			(recipe !== undefined && record.recipe !== recipe) ||
			!Array.isArray(record.segments) ||
			!record.segments.every((s) => (s.type === "text" || s.type === "marker") && typeof s.text === "string")
		)
			return null
		return record
	} catch {
		// Derived data is disposable. A malformed record must never hide the source conversation.
		return null
	}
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
	return messages.map((message, index) => {
		if (index >= messages.length - recentMessages) return recentContextMessage(message)
		const record = readCompactRecord(directory, sessionId, message, recipe)
		if (!record) return recentContextMessage(message)
		return {
			...message,
			[COMPACTED_CONTEXT]: true,
			content: record.segments.map((s) => s.text).join("\n") || "[EMPTY MESSAGE]",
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
