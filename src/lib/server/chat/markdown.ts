import { normalizeContent, type MessageContent, type MessagePart, type MessageRole } from "@clara/shared"

export interface FileChatMessage {
	id: number
	session_id: string
	role: MessageRole
	content: MessageContent
	created_at: number
	state: "streaming" | "final"
	/** Old summaries remain archived during migration, but never enter rolling context. */
	kind?: "raw" | "summary"
	finalized_at?: number | null
	request_id?: string
	reaction?: string
}

export interface FileChatMetadata {
	format: 1
	id: string
	name: string
	name_source: string
	created_at: number
	updated_at: number
	agent_id: string | null
	archived_at: number | null
	meta: Record<string, unknown>
}

export interface MarkdownChat {
	metadata: FileChatMetadata
	messages: FileChatMessage[]
}

const DIVIDER = "=== CHAT DIVIDER: "
const TYPES = new Set([
	"MESSAGE",
	"REASONING",
	"TOOL-CALL",
	"TOOL-RESPONSE",
	"IMAGE",
	"AUDIO",
	"VIDEO",
	"EXTERNAL-CONTEXT",
	"EMPTY",
	"CONTEXT-SUMMARY",
])

interface EntryMetadata {
	message: Omit<FileChatMessage, "content" | "session_id">
	version: MessageContent["version"]
	part: number
	source?: "speech"
	attributes?: Record<string, unknown>
	unclosed?: boolean
}

/** Prefix only reserved lines, including their existing escapes, so decoding is reversible. */
function escapeBody(body: string): string {
	return body.replace(/^(\\*)=== CHAT DIVIDER: /gm, "\\$1=== CHAT DIVIDER: ")
}

function unescapeBody(body: string): string {
	return body.replace(/^\\(\\*)=== CHAT DIVIDER: /gm, "$1=== CHAT DIVIDER: ")
}

function textSegments(text: string): { type: string; body: string; unclosed?: boolean }[] {
	const segments: { type: string; body: string; unclosed?: boolean }[] = []
	let offset = 0
	for (const match of text.matchAll(/<think>([\s\S]*?)(<\/think>|$)/g)) {
		if (match.index > offset) segments.push({ type: "MESSAGE", body: text.slice(offset, match.index) })
		segments.push({ type: "REASONING", body: match[1], ...(match[2] ? {} : { unclosed: true }) })
		offset = match.index + match[0].length
	}
	if (offset < text.length || !segments.length) segments.push({ type: "MESSAGE", body: text.slice(offset) })
	return segments
}

/** JSON front matter is a YAML subset; bodies remain readable Markdown, never encoded blobs. */
export function serializeMarkdownChat(chat: MarkdownChat): string {
	validateMetadata(chat.metadata)
	const entries: string[] = []
	const messageIds = new Set<number>()
	for (const message of chat.messages) {
		validateMessage(message, chat.metadata.id)
		if (messageIds.has(message.id)) throw new Error("Duplicate chat message ID")
		messageIds.add(message.id)
		const { content, session_id: _sessionId, ...messageMetadata } = message
		const parts: (MessagePart | null)[] = content.parts.length ? content.parts : [null]
		for (const [partIndex, part] of parts.entries()) {
			if (part) validatePart(part)
			const attributes =
				part?.type === "text"
					? Object.fromEntries(Object.entries(part).filter(([key]) => key !== "type" && key !== "text"))
					: {}
			const segments =
				part?.type === "text"
					? message.kind === "summary"
						? [{ type: "CONTEXT-SUMMARY", body: part.text }]
						: textSegments(part.text)
					: [
							{
								type: part
									? part.type
											.replaceAll("_", "-")
											.toUpperCase()
											.replace("TOOL-RESULT", "TOOL-RESPONSE")
									: "EMPTY",
								body: part ? JSON.stringify(part, null, 2) : "",
							},
						]
			for (const [segmentIndex, segment] of segments.entries()) {
				const speaker = segment.type === "TOOL-RESPONSE" ? "TOOL" : message.role === "user" ? "USER" : "CLARA"
				const info: EntryMetadata = {
					message: messageMetadata,
					version: content.version,
					part: partIndex,
					...(Object.keys(attributes).length ? { attributes } : {}),
					...(segment.unclosed ? { unclosed: true } : {}),
				}
				const tool =
					part?.type === "tool_call" || part?.type === "tool_result"
						? ` - CALL=${encodeURIComponent(part.id)} - TOOL=${encodeURIComponent(part.name)}`
						: ""
				const header = `${DIVIDER}${speaker} - ${new Date(message.created_at).toISOString()} - ${segment.type} - ID=${message.id}.${partIndex}.${segmentIndex}${tool} - META=${JSON.stringify(info)} ===`
				entries.push(`${header}\n${escapeBody(segment.body)}\n`)
			}
		}
	}
	return `---\n${JSON.stringify(chat.metadata, null, 2)}\n---\n${entries.join("")}`
}

export function parseMarkdownChat(text: string): MarkdownChat {
	if (!text.startsWith("---\n")) throw new Error("Chat file is missing its metadata header")
	const end = text.indexOf("\n---\n", 4)
	if (end < 0) throw new Error("Chat metadata header is incomplete")
	const metadata = JSON.parse(text.slice(4, end)) as FileChatMetadata
	validateMetadata(metadata)
	const body = text.slice(end + 5)
	const headers = [
		...body.matchAll(
			/^=== CHAT DIVIDER: (USER|CLARA|TOOL) - (\S+) - ([A-Z-]+) - ID=(\d+)\.(\d+)\.(\d+)(?: - CALL=(\S+) - TOOL=(\S+))? - META=(\{[^\n]*\}) ===\n/gm,
		),
	]
	if (body && (!headers.length || headers[0].index !== 0)) throw new Error("Chat body contains an invalid divider")
	const messages: FileChatMessage[] = []
	const seen = new Set<number>()
	const entryIds = new Set<string>()
	const nextSegment = new Map<string, number>()
	for (const [index, header] of headers.entries()) {
		const type = header[3]
		if (!TYPES.has(type)) throw new Error(`Unknown chat entry type: ${type}`)
		const info = JSON.parse(header[9]) as EntryMetadata
		const id = Number(header[4])
		const partIndex = Number(header[5])
		const segment = Number(header[6])
		const entryId = `${id}.${partIndex}.${segment}`
		const partId = `${id}.${partIndex}`
		if (entryIds.has(entryId) || segment !== (nextSegment.get(partId) ?? 0))
			throw new Error("Duplicate or out-of-order chat entry")
		entryIds.add(entryId)
		nextSegment.set(partId, segment + 1)
		if (info.message.id !== id || info.part !== partIndex || ![1, 2, 3].includes(info.version))
			throw new Error("Chat entry metadata does not match its divider")
		if (info.source !== undefined && info.source !== "speech") throw new Error("Invalid text source")
		if (
			info.attributes &&
			(typeof info.attributes !== "object" ||
				Array.isArray(info.attributes) ||
				Object.hasOwn(info.attributes, "type") ||
				Object.hasOwn(info.attributes, "text"))
		)
			throw new Error("Invalid text attributes")
		if (info.unclosed !== undefined && (info.unclosed !== true || type !== "REASONING"))
			throw new Error("Invalid reasoning metadata")
		let message = messages.at(-1)
		if (message?.id !== id) {
			if (seen.has(id) || partIndex !== 0 || Number(header[6]) !== 0)
				throw new Error("Chat message entries must be contiguous and start at part zero")
			seen.add(id)
			message = { ...info.message, session_id: metadata.id, content: { version: info.version, parts: [] } }
			validateMessage(message, metadata.id)
			messages.push(message)
		} else {
			const { content: _content, session_id: _sessionId, ...prior } = message
			if (JSON.stringify(prior) !== JSON.stringify(info.message) || message.content.version !== info.version)
				throw new Error("Conflicting metadata within a chat message")
		}
		if (new Date(message.created_at).toISOString() !== header[2])
			throw new Error("Chat entry timestamp does not match its metadata")
		const expectedSpeaker = type === "TOOL-RESPONSE" ? "TOOL" : message.role === "user" ? "USER" : "CLARA"
		if (header[1] !== expectedSpeaker) throw new Error("Chat entry speaker does not match its metadata")
		const start = header.index + header[0].length
		const end = headers[index + 1]?.index ?? body.length
		const escaped = body.slice(start, end)
		if (!escaped.endsWith("\n") || /^=== CHAT DIVIDER: /m.test(escaped))
			throw new Error("Chat entry is incomplete or contains an unescaped divider")
		const value = unescapeBody(escaped.slice(0, -1))
		if (type === "EMPTY") {
			if (value || message.content.parts.length || partIndex !== 0) throw new Error("Invalid empty chat message")
		} else if (type === "MESSAGE" || type === "REASONING" || type === "CONTEXT-SUMMARY") {
			if ((type === "CONTEXT-SUMMARY") !== (message.kind === "summary"))
				throw new Error("Summary entry does not match message kind")
			const text = type === "REASONING" ? `<think>${value}${info.unclosed ? "" : "</think>"}` : value
			const prior = message.content.parts[partIndex]
			const attributes = info.attributes ?? (info.source ? { source: info.source } : {})
			if (prior) {
				if (prior.type !== "text" || Number(header[6]) === 0) throw new Error("Invalid text segment order")
				const priorAttributes = Object.fromEntries(
					Object.entries(prior).filter(([key]) => key !== "type" && key !== "text"),
				)
				if (JSON.stringify(priorAttributes) !== JSON.stringify(attributes))
					throw new Error("Conflicting text attributes")
				prior.text += text
			} else {
				if (partIndex !== message.content.parts.length || Number(header[6]) !== 0)
					throw new Error("Invalid chat part order")
				message.content.parts.push({ ...attributes, type: "text", text })
			}
		} else {
			const part = JSON.parse(value) as MessagePart
			validatePart(part)
			const expectedType = type.toLowerCase().replaceAll("-", "_").replace("tool_response", "tool_result")
			if (part.type !== expectedType || partIndex !== message.content.parts.length || Number(header[6]) !== 0)
				throw new Error("Invalid structured chat part")
			if (part.type === "tool_call" || part.type === "tool_result") {
				if (header[7] !== encodeURIComponent(part.id) || header[8] !== encodeURIComponent(part.name))
					throw new Error("Tool pairing does not match the divider")
			} else if (header[7] || header[8]) throw new Error("Only tool entries can have tool pairing fields")
			message.content.parts.push(part)
		}
	}
	return { metadata, messages }
}

function validateMetadata(metadata: FileChatMetadata): void {
	if (
		metadata?.format !== 1 ||
		typeof metadata.id !== "string" ||
		!/^[a-zA-Z0-9_-]{1,180}$/.test(metadata.id) ||
		typeof metadata.name !== "string" ||
		!metadata.meta ||
		typeof metadata.meta !== "object" ||
		Array.isArray(metadata.meta)
	)
		throw new Error("Invalid chat metadata")
	for (const timestamp of [metadata.created_at, metadata.updated_at]) {
		if (!Number.isSafeInteger(timestamp) || !Number.isFinite(new Date(timestamp).getTime()))
			throw new Error("Invalid chat timestamp")
	}
}

function validateMessage(message: FileChatMessage, sessionId: string): void {
	if (
		!Number.isSafeInteger(message.id) ||
		message.id < 1 ||
		message.session_id !== sessionId ||
		!["user", "assistant"].includes(message.role) ||
		!["streaming", "final"].includes(message.state) ||
		(message.kind !== undefined && !["raw", "summary"].includes(message.kind)) ||
		!Number.isSafeInteger(message.created_at) ||
		!Number.isFinite(new Date(message.created_at).getTime()) ||
		![1, 2, 3].includes(message.content.version) ||
		!Array.isArray(message.content.parts)
	)
		throw new Error("Invalid chat message metadata")
}

function validatePart(part: MessagePart): void {
	if (!part || normalizeContent({ parts: [part] }).parts.length !== 1) throw new Error("Invalid chat part")
	if (part.type === "text" && typeof part.text !== "string") throw new Error("Chat text must be a string")
	if ((part.type === "tool_call" || part.type === "tool_result") && (!part.id || !part.name))
		throw new Error("Tool entries require a call ID and name")
}
