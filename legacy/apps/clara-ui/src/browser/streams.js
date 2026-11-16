import { normalizeContent, messageHasContent, textContent } from "./types.js"
import { formatLocalDateTime } from "./local-datetime.js"
export const CHAT_STREAM_LIVENESS_HEADER = "X-Clara-Chat-Liveness"
export const CHAT_STREAM_HEARTBEAT_MS = 10_000
export const CHAT_STREAM_IDLE_TIMEOUT_MS = 45_000
export const CHAT_STREAM_END_LINE = '{"type":"stream_end"}'
/** A transport failure: callers resume the existing run from their committed event cursor. */
export class ChatStreamInterruptedError extends Error {
	constructor(message = "Chat connection stopped delivering data") {
		super(message)
		this.name = "ChatStreamInterruptedError"
	}
}
export function encodeChatStreamEvent(event, eventIndex) {
	return `${JSON.stringify(eventIndex === undefined ? event : { ...event, eventIndex })}\n`
}
export function parseChatStreamLine(line) {
	const trimmed = line.trim()
	if (!trimmed) return null
	let parsed
	try {
		parsed = JSON.parse(trimmed)
	} catch {
		return null
	}
	if (!parsed || typeof parsed !== "object") return null
	const event = parsed
	const eventIndex = numericEventIndex(event.eventIndex)
	const indexed = (value) => (eventIndex === undefined ? value : { ...value, eventIndex })
	if (event.type === "text" && typeof event.text === "string") {
		return indexed({ type: "text", text: event.text })
	}
	if (event.type === "notice" && typeof event.text === "string") {
		return indexed({ type: "notice", text: event.text })
	}
	if (
		event.type === "retry" &&
		typeof event.attempt === "number" &&
		Number.isSafeInteger(event.attempt) &&
		event.attempt > 0 &&
		event.content &&
		typeof event.content === "object" &&
		Array.isArray(event.content.parts)
	) {
		return indexed({ type: "retry", attempt: event.attempt, content: normalizeContent(event.content) })
	}
	if (event.type === "tool_call" && typeof event.id === "string" && typeof event.name === "string") {
		return indexed({
			type: "tool_call",
			id: event.id,
			name: event.name,
			args: event.args ?? {},
		})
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
		(event.type === "image" || event.type === "video") &&
		typeof event.assetId === "string" &&
		event.assetId.trim() &&
		typeof event.filename === "string" &&
		typeof event.mimeType === "string" &&
		event.mimeType.startsWith(event.type === "video" ? "video/" : "image/")
	) {
		return indexed(normalizeContent({ parts: [event] }).parts[0])
	}
	if (
		event.type === "audio" &&
		typeof event.assetId === "string" &&
		event.assetId.trim() &&
		typeof event.filename === "string" &&
		typeof event.mimeType === "string" &&
		event.mimeType.startsWith("audio/")
	) {
		return indexed(normalizeContent({ parts: [event] }).parts[0])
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
function numericEventIndex(value) {
	return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined
}
export function parseChatContextUsage(value) {
	if (!value || typeof value !== "object") return null
	const raw = value
	const totalTokens = numericTokenCount(raw.totalTokens)
	if (totalTokens === null) return null
	return {
		...(typeof raw.model === "string" ? { model: raw.model } : {}),
		...(numericTokenCount(raw.requestIndex) === null ? {} : { requestIndex: numericTokenCount(raw.requestIndex) }),
		...(numericTokenCount(raw.promptTokens) === null ? {} : { promptTokens: numericTokenCount(raw.promptTokens) }),
		...(numericTokenCount(raw.completionTokens) === null
			? {}
			: { completionTokens: numericTokenCount(raw.completionTokens) }),
		totalTokens,
	}
}
/** Append committed message parts without overwriting previously received attachments. */
export function appendChatMessagePart(content, part) {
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
export async function readChatStream(body, options = {}) {
	const reader = body.getReader()
	const decoder = new TextDecoder()
	let buffer = ""
	let content = options.initialContent ?? textContent("")
	let lastEventIndex = options.afterEventIndex ?? -1
	let terminal = null
	let sawEvent = false
	let sawEnd = false
	const consumeLine = (line) => {
		if (sawEnd || terminal) return
		if (line.trim() === CHAT_STREAM_END_LINE) {
			sawEnd = true
			return
		}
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
			event.type === "audio" ||
			event.type === "video"
		) {
			content = appendChatMessagePart(content, event)
			options.onContent?.(content)
		}
		sawEvent = true
		if (event.type === "retry") {
			content = event.content
			options.onContent?.(content)
			options.onRetry?.(event.attempt)
		} else if (event.type === "context") {
			options.onContextUsage?.(event.usage)
		} else if (event.type === "notice") {
			options.onNotice?.(event.text)
		} else if (event.type === "steer") {
			// The server split the assistant message: everything streamed from here on
			// belongs to the fresh row, so the run-level accumulation restarts.
			options.onSteer?.(event)
			content = textContent("")
		} else if (event.type === "error") {
			terminal = { type: "error", content, error: event.error }
		}
	}
	try {
		while (!sawEnd && !terminal) {
			const { done, value } = await readChatChunk(
				reader,
				options.signal,
				options.idleTimeoutMs ?? (options.requireEndEvent ? CHAT_STREAM_IDLE_TIMEOUT_MS : 0),
			)
			if (done) break
			if (options.isActive && !options.isActive()) break
			buffer += decoder.decode(value, { stream: true })
			const lines = buffer.split("\n")
			buffer = lines.pop() ?? ""
			for (const line of lines) consumeLine(line)
		}
		buffer += decoder.decode()
		if (buffer.trim()) consumeLine(buffer)
		if (options.requireEndEvent && !sawEnd && !terminal && (!options.isActive || options.isActive()))
			throw new ChatStreamInterruptedError("Chat connection ended before the run finished")
	} finally {
		// Cancel only this subscription, including a reader stuck in read(). Never stop server generation.
		void reader.cancel().catch(() => {
			/* A disconnected transport may already be canceled. */
		})
		reader.releaseLock()
	}
	// TypeScript cannot follow assignments made inside consumeLine, so preserve
	// the declared union explicitly before returning the final content.
	const completed = terminal
	if (completed) return { ...completed, content }
	if (!sawEvent && !messageHasContent(content)) return { type: "empty" }
	return { type: "message", content }
}
function readChatChunk(reader, signal, idleTimeoutMs) {
	return new Promise((resolve, reject) => {
		let settled = false
		let timer
		const cleanup = () => {
			clearTimeout(timer)
			signal?.removeEventListener("abort", abort)
		}
		const fail = (error) => {
			if (settled) return
			settled = true
			cleanup()
			reject(error instanceof Error ? error : new Error(String(error), { cause: error }))
		}
		const abort = () => fail(new DOMException("Chat subscription canceled", "AbortError"))
		if (signal?.aborted) {
			abort()
			return
		}
		signal?.addEventListener("abort", abort, { once: true })
		if (idleTimeoutMs > 0) timer = setTimeout(() => fail(new ChatStreamInterruptedError()), idleTimeoutMs)
		void reader.read().then((chunk) => {
			if (settled) return
			settled = true
			cleanup()
			resolve(chunk)
		}, fail)
	})
}
export function parsePlaybookRunStreamLine(rawLine) {
	const line = rawLine.replace(/\r$/, "")
	if (!line.startsWith("data: ")) return null
	try {
		return JSON.parse(line.slice(6))
	} catch {
		return null
	}
}
export async function readPlaybookRunStream(body, onEvent) {
	const reader = body.getReader()
	const decoder = new TextDecoder()
	let buffer = ""
	while (true) {
		const { done, value } = await reader.read()
		if (done) break
		buffer += decoder.decode(value, { stream: true })
		const lines = buffer.split("\n")
		buffer = lines.pop() ?? ""
		for (const line of lines) {
			const event = parsePlaybookRunStreamLine(line)
			if (event) onEvent(event)
		}
	}
	buffer += decoder.decode()
	if (buffer.trim()) {
		const event = parsePlaybookRunStreamLine(buffer)
		if (event) onEvent(event)
	}
}
export async function readActivityStream(body, onEvent, options = {}) {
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
export function initialPlaybookRunViewState(status = "idle") {
	return {
		status,
		error: "",
		log: [],
		liveOutput: "",
	}
}
export function applyPlaybookRunEvent(state, event, nowText = formatLocalDateTime()) {
	const next = {
		status: state.status,
		error: state.error,
		log: state.log,
		liveOutput: state.liveOutput,
	}
	const append = (line) => {
		next.log = [...next.log, line]
	}
	switch (event.type) {
		case "live-stream:reset":
			return { state: initialPlaybookRunViewState("running") }
		case "live-stream:truncated":
			append(`! ${event.dropped} earlier event${event.dropped === 1 ? "" : "s"} dropped before reconnect`)
			break
		case "node:start":
			append(`> ${event.label}`)
			next.liveOutput = ""
			break
		case "node:waiting":
			append(`... ${event.label}: ${event.reason === "work_queue" ? "queued" : "waiting for agent idle"}`)
			break
		case "node:token":
			next.liveOutput = event.replace ? event.text : next.liveOutput + event.text
			break
		case "node:complete":
			append(`✓ ${event.label}`)
			break
		case "node:warn":
			append(`! ${event.label}: ${event.warning}`)
			break
		case "node:error":
			append(`✗ ${event.label}`)
			next.error = event.error
			break
		case "magi:output":
			return {
				state: next,
				effect: {
					magiOutput: {
						stepId: event.id,
						label: event.label,
						output: event.output,
						timestamp: nowText,
					},
				},
			}
		case "done":
			next.status = next.error ? "error" : "done"
			append("-- done --")
			break
		case "cancelled":
			next.status = "cancelled"
			next.error = ""
			append("-- cancelled --")
			break
		case "error":
			next.status = "error"
			next.error = event.error
			break
		case "node:skip":
			append(`- ${event.label}`)
			break
	}
	return { state: next }
}
function numericTokenCount(value) {
	return typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.floor(value) : null
}
function parseActivitySseBlock(block) {
	const data = block
		.split(/\r?\n/)
		.filter((line) => line.startsWith("data:"))
		.map((line) => line.slice(5).trimStart())
		.join("\n")
		.trim()
	if (!data) return null
	try {
		const parsed = JSON.parse(data)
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
function sseBoundaryIndex(value) {
	const lf = value.indexOf("\n\n")
	const crlf = value.indexOf("\r\n\r\n")
	if (lf === -1) return crlf
	if (crlf === -1) return lf
	return Math.min(lf, crlf)
}
function sseBoundaryLength(value, index) {
	return value.startsWith("\r\n\r\n", index) ? 4 : 2
}
