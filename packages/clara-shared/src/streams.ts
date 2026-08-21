import type {
	ActivityEnvelope,
	ChatContextUsage,
	ChatStreamEvent,
	TaskLiveStreamEvent,
	TaskRunViewEffect,
	TaskRunViewState,
	TaskRunStatus,
} from "./types.ts"
import { formatLocalDateTime } from "./local-datetime.ts"

export const STRUCTURED_CHAT_STREAM_HEADER = "X-Clara-Chat-Stream"
export const STRUCTURED_CHAT_STREAM_VALUE = "structured"

export type ChatStreamResult =
	| { type: "message"; text: string }
	| { type: "compact"; visibleText: string; payload: string }
	| { type: "error"; visibleText: string; error: string }
	| { type: "empty" }

export function encodeChatStreamEvent(event: ChatStreamEvent): string {
	return `${JSON.stringify(event)}\n`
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
	if (event.type === "text" && typeof event.text === "string") {
		return { type: "text", text: event.text }
	}
	if (event.type === "compact" && typeof event.payload === "string") {
		return { type: "compact", payload: event.payload }
	}
	if (event.type === "error" && typeof event.error === "string") {
		return { type: "error", error: event.error }
	}
	if (event.type === "context") {
		const usage = parseChatContextUsage(event.usage)
		if (usage) return { type: "context", usage }
	}
	if (
		event.type === "steer" &&
		Array.isArray(event.deliveredIds) &&
		event.deliveredIds.every((id) => typeof id === "number") &&
		typeof event.assistantMessageId === "number"
	) {
		return { type: "steer", deliveredIds: event.deliveredIds, assistantMessageId: event.assistantMessageId }
	}

	return null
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

export async function readChatStream(
	body: ReadableStream<Uint8Array>,
	options: {
		isActive?: () => boolean
		onVisibleText?: (text: string) => void
		onContextUsage?: (usage: ChatContextUsage) => void
		onSteer?: (steer: Extract<ChatStreamEvent, { type: "steer" }>) => void
	} = {},
): Promise<ChatStreamResult> {
	const reader = body.getReader()
	const decoder = new TextDecoder()
	let buffer = ""
	let visibleText = ""
	let terminal: ChatStreamResult | null = null
	let sawEvent = false

	const consumeLine = (line: string) => {
		const event = parseChatStreamLine(line)
		if (!event) return
		sawEvent = true
		if (event.type === "text") {
			visibleText += event.text
			options.onVisibleText?.(visibleText)
		} else if (event.type === "context") {
			options.onContextUsage?.(event.usage)
		} else if (event.type === "steer") {
			// The server split the assistant message: everything streamed from here on
			// belongs to the fresh row, so the run-level accumulation restarts.
			options.onSteer?.(event)
			visibleText = ""
		} else if (event.type === "compact") {
			terminal = { type: "compact", visibleText, payload: event.payload }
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
	if (terminal) return terminal
	if (!sawEvent && !visibleText) return { type: "empty" }
	return { type: "message", text: visibleText }
}

export function parseTaskRunStreamLine(rawLine: string): TaskLiveStreamEvent | null {
	const line = rawLine.replace(/\r$/, "")
	if (!line.startsWith("data: ")) return null
	try {
		return JSON.parse(line.slice(6)) as TaskLiveStreamEvent
	} catch {
		return null
	}
}

export async function readTaskRunStream(
	body: ReadableStream<Uint8Array>,
	onEvent: (event: TaskLiveStreamEvent) => void,
): Promise<void> {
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
			const event = parseTaskRunStreamLine(line)
			if (event) onEvent(event)
		}
	}

	buffer += decoder.decode()
	if (buffer.trim()) {
		const event = parseTaskRunStreamLine(buffer)
		if (event) onEvent(event)
	}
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

export function initialTaskRunViewState(status: TaskRunStatus = "idle"): TaskRunViewState {
	return {
		status,
		error: "",
		log: [],
		liveOutput: "",
	}
}

export function applyTaskRunEvent(
	state: TaskRunViewState,
	event: TaskLiveStreamEvent,
	nowText = formatLocalDateTime(),
): { state: TaskRunViewState; effect?: TaskRunViewEffect } {
	const next: TaskRunViewState = {
		status: state.status,
		error: state.error,
		log: state.log,
		liveOutput: state.liveOutput,
	}
	const append = (line: string) => {
		next.log = [...next.log, line]
	}

	switch (event.type) {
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
			next.liveOutput += event.text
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
