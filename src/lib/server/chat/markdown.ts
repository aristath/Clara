import { jobSummary } from "../tools/jobs/summary.ts"
import type { ToolResult } from "../tools/types"
import { normalizeContent, type MessageContent, type MessagePart, type MessageRole } from "@clara/shared"

export interface FileChatMessage {
	compact?: import("./compact-view.ts").CompactRecord
	actions?: Record<string, StoredAction>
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

const marker = (name: string) => `<!-- clara:${name} -->`
const escapeBody = (body: string) => body.replace(/^(\\*)<!-- clara:/gm, "\\$1<!-- clara:")
const unescapeBody = (body: string) => body.replace(/^\\(\\*)<!-- clara:/gm, "$1<!-- clara:")
const json = (value: unknown) => JSON.stringify(value)
const section = (name: string, metadata: unknown, body = "") =>
	`${marker(name)}\n${json(metadata)}\n${escapeBody(body)}\n`
const iso = (timestamp: number) => new Date(timestamp).toISOString()
function timestamp(value: unknown): number {
	if (typeof value !== "string" || !/^\d{4}-\d\d-\d\dT/.test(value) || !Number.isFinite(Date.parse(value)))
		throw new Error("Invalid ISO chat timestamp")
	return Date.parse(value)
}

export function serializeAction(id: string, action: StoredAction): string {
	if (action.meta.id !== id) throw new Error("Action identity does not match its record")
	const payloads = structuredClone(action.payloads)
	const input = payloads["args.json"],
		output = payloads["result.json"]
	const result = output?.value as Record<string, unknown> | undefined
	const hasText = typeof result?.text === "string"
	const text = hasText ? (result.text as string) : ""
	const meta = { ...action.meta }
	if (meta.owner && meta.summary) {
		const derived = jobSummary(
			(input?.value ?? {}) as Record<string, unknown>,
			(result ?? null) as ToolResult | null,
		)
		const overrides = Object.fromEntries(
			Object.entries(meta.summary as Record<string, unknown>).filter(
				([key, value]) =>
					JSON.stringify(value) !== JSON.stringify((derived as unknown as Record<string, unknown>)[key]),
			),
		)
		if (Object.keys(overrides).length) meta.summary = overrides
		else delete meta.summary
	}
	if (meta.owner) {
		for (const [key, value] of Object.entries({
			resources: [],
			dependencies: [],
			external: [],
			event: null,
			deliveredAt: null,
			mode: "wait",
		}))
			if (JSON.stringify(meta[key]) === JSON.stringify(value)) delete meta[key]
		const owner = meta.owner as { runId: string }
		if (meta.callKey === `${owner.runId}:${String(meta.callId)}`) delete meta.callKey
	}
	if (hasText) delete result.text
	delete payloads["args.json"]
	delete payloads["result.json"]
	return section(
		"action",
		{
			...meta,
			...(input ? { input: input.value, ...(input.revision ? { input_revision: input.revision } : {}) } : {}),
			...(output
				? {
						outcome: result,
						...(output.revision !== meta.resultRevision ? { outcome_revision: output.revision } : {}),
						...(hasText ? { outcome_text: true } : {}),
					}
				: {}),
			...(Object.keys(payloads).length ? { checkpoints: payloads } : {}),
		},
		text,
	)
}

export function parseAction(info: Record<string, unknown>, body: string): StoredAction {
	const { input, input_revision = 0, outcome, outcome_revision, outcome_text, checkpoints, ...meta } = info
	if (typeof meta.id !== "string") throw new Error("Missing action identity")
	if (meta.owner) {
		meta.resources ??= []
		meta.dependencies ??= []
		meta.external ??= []
		meta.event ??= null
		meta.deliveredAt ??= null
		meta.mode ??= "wait"
		meta.callKey ??= `${(meta.owner as { runId: string }).runId}:${String(meta.callId)}`
	}
	const payloads = (checkpoints ?? {}) as StoredAction["payloads"]
	if (typeof payloads !== "object" || Array.isArray(payloads)) throw new Error("Invalid action checkpoints")
	if (input !== undefined) {
		if (!input || typeof input !== "object" || Array.isArray(input)) throw new Error("Invalid action input")
		payloads["args.json"] = { revision: input_revision as number, value: input }
	}
	if (outcome !== undefined) {
		if (!outcome || typeof outcome !== "object" || Array.isArray(outcome)) throw new Error("Invalid action outcome")
		payloads["result.json"] = {
			revision: (outcome_revision ?? meta.resultRevision ?? 0) as number,
			value: { ...outcome, ...(outcome_text ? { text: body } : {}) },
		}
	}
	if (body && !outcome_text) throw new Error("Outcome prose without result metadata")
	if (meta.owner)
		meta.summary = {
			...jobSummary(
				(input ?? {}) as Record<string, unknown>,
				(payloads["result.json"]?.value ?? null) as ToolResult | null,
			),
			...(meta.summary as Record<string, unknown> | undefined),
		}
	return { meta, payloads }
}

/** A block is independently addressable; prose is never JSON-escaped. */
export function serializeMarkdownChat(chat: MarkdownChat): string {
	validateMetadata(chat.metadata)
	let output = section("chat", {
		...chat.metadata,
		created_at: iso(chat.metadata.created_at),
		updated_at: iso(chat.metadata.updated_at),
		archived_at: chat.metadata.archived_at === null ? null : iso(chat.metadata.archived_at),
	})
	if (chat.state) {
		const { results, queue, runs, checkpoints, ...state } = chat.state
		const read = state.read as { pending?: Record<string, string> } | undefined
		const reader = state.reader as { messages?: Record<string, unknown>[] } | undefined
		if (read?.pending) delete state.read
		if (Array.isArray(reader?.messages)) delete state.reader
		if (Object.keys(state).length) output += section("state", state)
		if (read?.pending) {
			const { pending, ...metadata } = read
			output += section("read", metadata)
			for (const [id, token] of Object.entries(pending)) output += section("read-pending", { id, token })
		}
		if (Array.isArray(reader?.messages)) {
			const { messages, ...metadata } = reader
			output += section("reader", metadata)
			for (const source of messages) output += section("reader-source", source)
		}
		for (const run of Object.values(runs ?? {})) output += section("run", run)
		for (const [id, record] of Object.entries(checkpoints ?? {}))
			output += section("checkpoint", { id, ...(record as Record<string, unknown>) })
		for (const row of Object.values(queue ?? {})) {
			const { content, ...metadata } = row as Record<string, unknown>
			const pending = typeof content === "string" ? (JSON.parse(content) as MessageContent) : undefined
			output += section("queued", { ...metadata, ...(pending ? { version: pending.version } : {}) })
			for (const part of pending?.parts ?? []) {
				const descriptor = { ...part } as Record<string, unknown>
				const field =
					part.type === "text" || part.type === "external_context"
						? "text"
						: part.type === "tool_result"
							? "result"
							: undefined
				const prose = field ? (descriptor[field] as string) : ""
				if (field) delete descriptor[field]
				output += section("queued-part", descriptor, prose)
			}
		}
		for (const [id, value] of Object.entries(results ?? {})) {
			const { content, ...metadata } = value as Record<string, unknown>
			output += section("result", { ...metadata, id }, typeof content === "string" ? content : "")
		}
	}
	if (chat.note !== undefined) output += section("note", {}, chat.note)
	const actions = (items: Record<string, StoredAction> = {}) =>
		Object.entries(items)
			.map(([id, action]) => serializeAction(id, action))
			.join("")
	output += actions(chat.actions)
	const seen = new Set<number>()
	for (const message of chat.messages) {
		validateMessage(message, chat.metadata.id)
		if (seen.has(message.id)) throw new Error("Duplicate chat message ID")
		seen.add(message.id)
		const { content, session_id: _sessionId, compact, actions: ownedActions, state, ...metadata } = message
		const simple =
			content.parts.length === 1 && content.parts[0].type === "text" && Object.keys(content.parts[0]).length === 2
		output += section(
			"message",
			{
				...metadata,
				created_at: iso(message.created_at),
				...(state !== "final" ? { state } : {}),
				...(content.version !== 1 ? { version: content.version } : {}),
				...(!simple ? { simple: false } : {}),
			},
			simple ? (content.parts[0] as { text: string }).text : "",
		)
		if (!simple)
			for (const part of content.parts) {
				validatePart(part)
				const field =
					part.type === "text" || part.type === "external_context"
						? "text"
						: part.type === "tool_result"
							? "result"
							: undefined
				const descriptor = { ...part } as Record<string, unknown>
				const prose = field ? (descriptor[field] as string) : ""
				if (field) delete descriptor[field]
				output += section("part", descriptor, prose)
			}
		if (compact) {
			const { segments, ...metadata } = compact
			output += section("compacted", metadata)
			for (const segment of segments) output += section("segment", { type: segment.type }, segment.text)
		}
		output += actions(ownedActions)
		output += marker("end-message") + "\n"
	}
	return output
}

export interface MarkdownBlock {
	kind: string
	metadata: Record<string, unknown>
	body: string
	line: number
}

/** Identity/privacy can be read independently of a damaged later message block. */
export function parseChatMetadata(text: string): FileChatMetadata {
	if (!text.startsWith("<!-- clara:chat -->\n")) throw new Error("Missing chat metadata header")
	const start = text.indexOf("\n") + 1,
		end = text.indexOf("\n", start)
	if (end < 0) throw new Error("Incomplete chat metadata header")
	let header: Record<string, unknown>
	try {
		header = JSON.parse(text.slice(start, end)) as Record<string, unknown>
	} catch {
		throw new Error("Invalid chat metadata JSON")
	}
	if (!header || typeof header !== "object" || Array.isArray(header)) throw new Error("Invalid chat metadata record")
	const metadata = {
		...header,
		created_at: timestamp(header.created_at),
		updated_at: timestamp(header.updated_at),
		archived_at: header.archived_at === null ? null : timestamp(header.archived_at),
	} as unknown as FileChatMetadata
	validateMetadata(metadata)
	return metadata
}

/** Read a complete good block without requiring other message metadata to parse. */
export function selectedMessageDocument(text: string, id: number): string {
	const metadata = parseChatMetadata(text)
	const headers = [...text.matchAll(/^<!-- clara:message -->\n([^\n]*)\n/gm)]
	for (const [index, header] of headers.entries()) {
		let info: { id?: number }
		try {
			info = JSON.parse(header[1]) as { id?: number }
		} catch {
			continue
		}
		if (info.id !== id) continue
		const end = /^<!-- clara:end-message -->\n/gm
		end.lastIndex = header.index + header[0].length
		const boundary = end.exec(text)
		if (!boundary || boundary.index >= (headers[index + 1]?.index ?? text.length))
			throw new Error(`Message ${id} is incomplete`)
		const selected =
			serializeMarkdownChat({ metadata, messages: [] }) +
			text.slice(header.index, boundary.index + boundary[0].length)
		parseMarkdownChat(selected)
		return selected
	}
	throw new Error("Message not found; read raw pages to inspect damaged metadata")
}
/** Shared by chunk readers and migration diagnostics. Errors include the block's physical line. */
export function markdownBlocks(text: string): MarkdownBlock[] {
	const headers = [...text.matchAll(/^<!-- clara:([a-z-]+) -->\n/gm)]
	if (!headers.length || headers[0].index !== 0) throw new Error("Missing chat metadata header")
	let line = 1,
		previous = 0
	return headers.map((header, i) => {
		line += text.slice(previous, header.index).split("\n").length - 1
		previous = header.index
		const rest = text.slice(header.index + header[0].length, headers[i + 1]?.index ?? text.length)
		if (header[1] === "end-message") {
			if (rest !== "") throw new Error(`Unexpected text after end-message at line ${line}`)
			return { kind: header[1], metadata: {}, body: "", line }
		}
		const end = rest.indexOf("\n")
		try {
			if (end < 0 || !rest.endsWith("\n")) throw new Error("Incomplete block")
			const metadata: unknown = JSON.parse(rest.slice(0, end))
			if (!metadata || typeof metadata !== "object" || Array.isArray(metadata))
				throw new Error("Expected metadata object")
			return {
				kind: header[1],
				metadata: metadata as Record<string, unknown>,
				body: unescapeBody(rest.slice(end + 1, -1)),
				line,
			}
		} catch {
			throw new Error(
				`Invalid ${header[1]} metadata at line ${line}: expected a complete JSON object and block ending`,
			)
		}
	})
}

export function parseMarkdownChat(text: string): MarkdownChat {
	const blocks = markdownBlocks(text)
	if (blocks[0].kind !== "chat") throw new Error("Missing chat metadata")
	const header = blocks[0].metadata
	if (blocks[0].body) throw new Error("Unexpected prose in chat metadata; use a note or message block")
	const metadata = {
		...header,
		created_at: timestamp(header.created_at),
		updated_at: timestamp(header.updated_at),
		archived_at: header.archived_at === null ? null : timestamp(header.archived_at),
	} as unknown as FileChatMetadata
	validateMetadata(metadata)
	const chat: MarkdownChat = { metadata, messages: [] }
	const seen = new Set<number>()
	let message: FileChatMessage | undefined
	let compact: FileChatMessage["compact"]
	let simpleMessage = false
	let queued: { row: Record<string, unknown>; content: MessageContent } | undefined
	let ended = false
	for (const block of blocks.slice(1)) {
		const { kind, metadata: info, body, line } = block
		const fail: (detail: string) => never = (detail) => {
			throw new Error(`Invalid ${kind} at line ${line}: ${detail}`)
		}
		if (kind !== "queued-part") queued = undefined
		if (kind === "message") {
			if (message) fail("previous message has no end boundary")
			const { version = 1, simple = true, state = "final", ...fields } = info
			if (typeof simple !== "boolean" || (!simple && body)) fail("invalid message body layout")
			simpleMessage = simple
			message = {
				...fields,
				created_at: timestamp(fields.created_at),
				state,
				session_id: metadata.id,
				content: { version, parts: simple ? [{ type: "text", text: body }] : [] },
			} as FileChatMessage
			validateMessage(message, metadata.id)
			if (seen.has(message.id)) fail("duplicate message ID")
			seen.add(message.id)
			chat.messages.push(message)
			compact = undefined
			ended = true
		} else if (kind === "end-message") {
			if (!message) fail("no open message")
			message = undefined
			compact = undefined
		} else if (kind === "part") {
			if (!message || compact || simpleMessage) fail("part outside multipart message content")
			const field =
				info.type === "text" || info.type === "external_context"
					? "text"
					: info.type === "tool_result"
						? "result"
						: undefined
			const part = { ...info, ...(field ? { [field]: body } : {}) } as unknown as MessagePart
			validatePart(part)
			message.content.parts.push(part)
		} else if (kind === "compacted") {
			if (!message || compact || body) fail("unexpected compaction")
			compact = { ...info, segments: [] } as unknown as NonNullable<FileChatMessage["compact"]>
			if (compact.messageId !== message.id) fail("compaction message ID mismatch")
			message.compact = compact
		} else if (kind === "segment") {
			if (!compact || !["text", "marker"].includes(info.type as string)) fail("invalid compact segment")
			compact.segments.push({ type: info.type as "text" | "marker", text: body })
		} else if (kind === "queued") {
			if (message || ended || body || !Number.isSafeInteger(info.id)) fail("invalid queued input")
			const { version, ...row } = info
			if (version !== undefined) {
				if (![1, 2, 3].includes(version as number)) fail("invalid pending content version")
				queued = { row, content: { version: version as MessageContent["version"], parts: [] } }
				row.content = JSON.stringify(queued.content)
			}
			const queue = ((chat.state ??= {}).queue ??= {})
			if (queue[String(info.id)]) fail("duplicate queued input")
			queue[String(info.id)] = row
		} else if (kind === "queued-part") {
			if (!queued) fail("pending content without its queue record")
			const field =
				info.type === "text" || info.type === "external_context"
					? "text"
					: info.type === "tool_result"
						? "result"
						: undefined
			const part = { ...info, ...(field ? { [field]: body } : {}) } as unknown as MessagePart
			validatePart(part)
			queued.content.parts.push(part)
			queued.row.content = JSON.stringify({ ...queued.content, parts: normalizeContent(queued.content).parts })
		} else if (kind === "action") {
			const target = message ? (message.actions ??= {}) : (chat.actions ??= {})
			if (target[info.id as string]) fail("duplicate action ID")
			let action: StoredAction
			try {
				action = parseAction(info, body)
			} catch {
				fail("invalid action record")
			}

			target[info.id as string] = action!
		} else if (["read", "read-pending", "reader", "reader-source", "run", "checkpoint"].includes(kind)) {
			if (message || ended || body) fail("unexpected runtime state block")
			const state = (chat.state ??= {})
			if (kind === "read") {
				if (state.read) fail("duplicate reading state")
				state.read = { ...info, pending: {} }
			} else if (kind === "read-pending") {
				const read = state.read as { pending: Record<string, unknown> } | undefined
				if (!read || typeof info.id !== "string" || read.pending[info.id]) fail("invalid pending read receipt")
				read.pending[info.id] = info.token
			} else if (kind === "reader") {
				if (state.reader) fail("duplicate bookmark")
				state.reader = { ...info, messages: [] }
			} else if (kind === "reader-source") {
				const reader = state.reader as { messages: unknown[] } | undefined
				if (!reader) fail("source outside bookmark")
				reader.messages.push(info)
			} else {
				if (typeof info.id !== "string") fail("missing runtime record ID")
				const records = kind === "run" ? (state.runs ??= {}) : (state.checkpoints ??= {})
				if (records[info.id]) fail("duplicate runtime record ID")
				if (kind === "run") records[info.id] = info
				else {
					const { id, ...record } = info
					records[id] = record
				}
			}
		} else {
			if (message || ended) fail("chat state must precede messages")
			if (kind === "result" && typeof info.id === "string") {
				const results = ((chat.state ??= {}).results ??= {})
				if (results[info.id]) fail("duplicate result")
				results[info.id] = { ...info, content: body }
			} else if (kind === "state" && chat.state === undefined && !body) chat.state = info
			else if (kind === "note" && chat.note === undefined) chat.note = body
			else fail("unknown or repeated section")
		}
	}
	if (message) throw new Error(`Message ${message.id} has no end boundary`)
	return chat
}
function validateMetadata(metadata: FileChatMetadata): void {
	if (
		metadata?.format !== 2 ||
		typeof metadata.id !== "string" ||
		!/^[a-zA-Z0-9_-]{1,180}$/.test(metadata.id) ||
		typeof metadata.name !== "string" ||
		typeof metadata.name_source !== "string" ||
		(metadata.agent_id !== null && typeof metadata.agent_id !== "string") ||
		(metadata.archived_at !== null &&
			(!Number.isSafeInteger(metadata.archived_at) ||
				!Number.isFinite(new Date(metadata.archived_at).getTime()))) ||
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
