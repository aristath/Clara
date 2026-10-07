import { formatToolCallTrace, formatToolResultTrace } from "./tool-trace.ts"
import {
	normalizeContent,
	messageHasContent,
	textContent,
	type ImagePart,
	type AudioPart,
	type MessageContent,
	type ActivityEnvelope,
	type ChatContextUsage,
	type ChatStreamEvent,
} from "./types.ts"

export const STRUCTURED_CHAT_STREAM_HEADER = "X-Clara-Chat-Stream"
export const STRUCTURED_CHAT_STREAM_VALUE = "structured"

export type ChatStreamResult =
	| { type: "message"; text: string }
	| { type: "compact"; visibleText: string; payload: string }
	| { type: "error"; visibleText: string; error: string }
	| { type: "empty" }

export function encodeChatStreamEvent(event: ChatStreamEvent, eventIndex?: number): string {
	return `${JSON.stringify(eventIndex === undefined ? event : { ...event, eventIndex })}\n`
}

export function parseChatStreamLine(line: string): ChatStreamEvent | null {
	const trimmed = line.trim()
	if (!trimmed) return null

	let parsed: unknown
	try {
		parsed = JSON.parse(trimmed)
	} catch {
		return null
	}

	if (!parsed || typeof parsed !== "object") return null
	const event = parsed as Record<string, unknown>
	const eventIndex = numericEventIndex(event.eventIndex)
	const indexed = <T extends ChatStreamEvent>(value: T): T =>
		eventIndex === undefined ? value : { ...value, eventIndex }
	if (event.type === "text" && typeof event.text === "string") {
		return indexed({ type: "text", text: event.text })
	}
	if (event.type === "notice" && typeof event.text === "string") {
		return indexed({ type: "notice", text: event.text })
	}
	if (event.type === "tool_call" && typeof event.id === "string" && typeof event.name === "string") {
		return indexed({ type: "tool_call", id: event.id, name: event.name, args: event.args ?? {} })
	}
	if (
		event.type === "tool_result" &&
		typeof event.id === "string" &&
		typeof event.name === "string" &&
		typeof event.result === "string"
	) {
		return indexed({
			type: "tool_result",
			id: event.id,
			name: event.name,
			result: event.result,
			...(event.isError === true ? { isError: true } : {}),
		})
	}
	if (
		event.type === "image" &&
		typeof event.assetId === "string" &&
		event.assetId.trim() &&
		typeof event.filename === "string" &&
		typeof event.mimeType === "string" &&
		event.mimeType.startsWith("image/")
	) {
		return indexed(normalizeContent({ parts: [event] }).parts[0] as ImagePart)
	}
	if (
		event.type === "audio" &&
		typeof event.assetId === "string" &&
		event.assetId.trim() &&
		typeof event.filename === "string" &&
		typeof event.mimeType === "string" &&
		event.mimeType.startsWith("audio/")
	) {
		return indexed(normalizeContent({ parts: [event] }).parts[0] as AudioPart)
	}
	if (event.type === "compact" && typeof event.payload === "string") {
		return indexed({ type: "compact", payload: event.payload })
	}
	if (event.type === "compaction_committed") {
		const assistantMessageId =
			typeof event.assistantMessageId === "number" &&
			Number.isSafeInteger(event.assistantMessageId) &&
			event.assistantMessageId > 0
				? event.assistantMessageId
				: undefined
		if (assistantMessageId === undefined) {
			return typeof event.payload === "string" ? indexed({ type: "compact", payload: event.payload }) : null
		}
		return indexed({
			type: "compaction_committed",
			...(typeof event.payload === "string" ? { payload: event.payload } : {}),
			assistantMessageId,
		})
	}
	if (
		event.type === "context_snapshot_committed" &&
		positiveSafeInteger(event.snapshotId) &&
		Array.isArray(event.summaryMessageIds) &&
		event.summaryMessageIds.length > 0 &&
		event.summaryMessageIds.every(positiveSafeInteger)
	) {
		return indexed({
			type: "context_snapshot_committed",
			snapshotId: event.snapshotId,
			summaryMessageIds: event.summaryMessageIds,
		})
	}
	if (event.type === "error" && typeof event.error === "string") {
		return indexed({ type: "error", error: event.error })
	}
	if (event.type === "context") {
		const usage = parseChatContextUsage(event.usage)
		if (usage) return indexed({ type: "context", usage })
	}
	if (
		event.type === "steer" &&
		Array.isArray(event.deliveredIds) &&
		event.deliveredIds.every((id) => typeof id === "number") &&
		typeof event.assistantMessageId === "number"
	) {
		return indexed({
			type: "steer",
			deliveredIds: event.deliveredIds,
			assistantMessageId: event.assistantMessageId,
		})
	}

	return null
}

function numericEventIndex(value: unknown): number | undefined {
	return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined
}

function positiveSafeInteger(value: unknown): value is number {
	return typeof value === "number" && Number.isSafeInteger(value) && value > 0
}

export function parseChatContextUsage(value: unknown): ChatContextUsage | null {
	if (!value || typeof value !== "object") return null
	const raw = value as Record<string, unknown>
	const totalTokens = numericTokenCount(raw.totalTokens)
	if (totalTokens === null) return null
	return {
		...(typeof raw.model === "string" ? { model: raw.model } : {}),
		...(numericTokenCount(raw.requestIndex) === null ? {} : { requestIndex: numericTokenCount(raw.requestIndex)! }),
		...(numericTokenCount(raw.promptTokens) === null ? {} : { promptTokens: numericTokenCount(raw.promptTokens)! }),
		...(numericTokenCount(raw.completionTokens) === null
			? {}
			: { completionTokens: numericTokenCount(raw.completionTokens)! }),
		totalTokens,
	}
}

/** Append committed message parts without overwriting previously received attachments. */
export function appendChatMessagePart(
	content: MessageContent,
	part: Extract<ChatStreamEvent, { type: "text" | "tool_call" | "tool_result" | "image" | "audio" }>,
): MessageContent {
	const parts = [...content.parts]
	const previous = parts.at(-1)
	if (part.type === "text" && previous?.type === "text")
		parts[parts.length - 1] = { type: "text", text: previous.text + part.text }
	else {
		const { eventIndex: _eventIndex, ...messagePart } = part
		parts.push(messagePart)
	}
	return normalizeContent({ parts })
}

export async function readChatStream(
	body: ReadableStream<Uint8Array>,
	options: {
		isActive?: () => boolean
		onVisibleText?: (text: string) => void
		onContent?: (content: MessageContent) => void
		onContextUsage?: (usage: ChatContextUsage) => void
		onNotice?: (text: string) => void
		onSteer?: (steer: Extract<ChatStreamEvent, { type: "steer" }>) => void
		onContextSnapshot?: (snapshot: Extract<ChatStreamEvent, { type: "context_snapshot_committed" }>) => void
		onEventIndex?: (eventIndex: number) => void
		initialVisibleText?: string
		initialContent?: MessageContent
		afterEventIndex?: number
	} = {},
): Promise<ChatStreamResult> {
	const reader = body.getReader()
	const decoder = new TextDecoder()
	let buffer = ""
	let visibleText = options.initialVisibleText ?? ""
	let content = options.initialContent ?? textContent("")
	let lastEventIndex = options.afterEventIndex ?? -1
	let terminal: ChatStreamResult | null = null
	let sawEvent = false

	const consumeLine = (line: string) => {
		const event = parseChatStreamLine(line)
		if (!event) return
		if (event.eventIndex !== undefined) {
			if (event.eventIndex <= lastEventIndex) return
			lastEventIndex = event.eventIndex
			options.onEventIndex?.(event.eventIndex)
		}
		if (
			event.type === "text" ||
			event.type === "tool_call" ||
			event.type === "tool_result" ||
			event.type === "image" ||
			event.type === "audio"
		) {
			content = appendChatMessagePart(content, event)
			options.onContent?.(content)
		}
		sawEvent = true
		if (event.type === "text") {
			visibleText += event.text
			options.onVisibleText?.(visibleText)
		} else if (event.type === "tool_call") {
			visibleText += formatToolCallTrace(event.name, event.args)
			options.onVisibleText?.(visibleText)
		} else if (event.type === "tool_result") {
			visibleText += formatToolResultTrace(event.name, event.result)
			options.onVisibleText?.(visibleText)
		} else if (event.type === "context") {
			options.onContextUsage?.(event.usage)
		} else if (event.type === "notice") {
			options.onNotice?.(event.text)
		} else if (event.type === "steer") {
			// The server split the assistant message: everything streamed from here on
			// belongs to the fresh row, so the run-level accumulation restarts.
			options.onSteer?.(event)
			visibleText = ""
			content = textContent("")
		} else if (event.type === "context_snapshot_committed") {
			options.onContextSnapshot?.(event)
		} else if (event.type === "compact" || event.type === "compaction_committed") {
			terminal = { type: "compact", visibleText, payload: event.payload ?? "" }
		} else if (event.type === "error") {
			terminal = { type: "error", visibleText, error: event.error }
		}
	}

	while (true) {
		const { done, value } = await reader.read()
		if (done) break
		if (options.isActive && !options.isActive()) break
		buffer += decoder.decode(value, { stream: true })
		const lines = buffer.split("\n")
		buffer = lines.pop() ?? ""
		for (const line of lines) consumeLine(line)
	}

	buffer += decoder.decode()
	if (buffer.trim()) consumeLine(buffer)
	// TypeScript cannot follow assignments made inside consumeLine, so preserve
	// the declared union explicitly before refreshing the final visible text.
	const completed = terminal as Extract<ChatStreamResult, { visibleText: string }> | null
	if (completed) return { ...completed, visibleText }
	if (!sawEvent && !visibleText && !messageHasContent(content)) return { type: "empty" }
	return { type: "message", text: visibleText }
}

export async function readActivityStream(
	body: ReadableStream<Uint8Array>,
	onEvent: (event: ActivityEnvelope) => void,
	options: { isActive?: () => boolean } = {},
): Promise<void> {
	const reader = body.getReader()
	const decoder = new TextDecoder()
	let buffer = ""

	while (true) {
		const { done, value } = await reader.read()
		if (done) break
		if (options.isActive && !options.isActive()) break
		buffer += decoder.decode(value, { stream: true })
		let boundary = sseBoundaryIndex(buffer)
		while (boundary !== -1) {
			const block = buffer.slice(0, boundary)
			buffer = buffer.slice(boundary + sseBoundaryLength(buffer, boundary))
			const event = parseActivitySseBlock(block)
			if (event) onEvent(event)
			boundary = sseBoundaryIndex(buffer)
		}
	}

	buffer += decoder.decode()
	if (buffer.trim()) {
		const event = parseActivitySseBlock(buffer)
		if (event) onEvent(event)
	}
}
function numericTokenCount(value: unknown): number | null {
	return typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.floor(value) : null
}

function parseActivitySseBlock(block: string): ActivityEnvelope | null {
	const data = block
		.split(/\r?\n/)
		.filter((line) => line.startsWith("data:"))
		.map((line) => line.slice(5).trimStart())
		.join("\n")
		.trim()
	if (!data) return null
	try {
		const parsed = JSON.parse(data) as ActivityEnvelope
		if (
			typeof parsed.seq === "number" &&
			typeof parsed.ts === "string" &&
			typeof parsed.type === "string" &&
			parsed.event &&
			typeof parsed.event === "object"
		) {
			return parsed
		}
	} catch {
		return null
	}
	return null
}

function sseBoundaryIndex(value: string): number {
	const lf = value.indexOf("\n\n")
	const crlf = value.indexOf("\r\n\r\n")
	if (lf === -1) return crlf
	if (crlf === -1) return lf
	return Math.min(lf, crlf)
}

function sseBoundaryLength(value: string, index: number): number {
	return value.startsWith("\r\n\r\n", index) ? 4 : 2
}
