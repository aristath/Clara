export interface ChatContextUsage {
	model?: string
	requestIndex?: number
	promptTokens?: number
	completionTokens?: number
	totalTokens: number
}

export type ChatStreamEvent =
	| { type: "text"; text: string }
	| { type: "context"; usage: ChatContextUsage }
	| { type: "compact"; payload: string }
	| { type: "error"; error: string }

export const STRUCTURED_CHAT_STREAM_HEADER = "X-Clara-Chat-Stream"
export const STRUCTURED_CHAT_STREAM_VALUE = "structured"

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

	return null
}

export function parseChatContextUsage(value: unknown): ChatContextUsage | null {
	if (!value || typeof value !== "object") return null
	const raw = value as Record<string, unknown>
	const totalTokens = numericTokenCount(raw.totalTokens)
	if (totalTokens === null) return null
	return {
		...(typeof raw.model === "string" ? { model: raw.model } : {}),
		...(numericTokenCount(raw.requestIndex) !== null ? { requestIndex: numericTokenCount(raw.requestIndex)! } : {}),
		...(numericTokenCount(raw.promptTokens) !== null ? { promptTokens: numericTokenCount(raw.promptTokens)! } : {}),
		...(numericTokenCount(raw.completionTokens) !== null ? { completionTokens: numericTokenCount(raw.completionTokens)! } : {}),
		totalTokens,
	}
}

function numericTokenCount(value: unknown): number | null {
	return typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.floor(value) : null
}
