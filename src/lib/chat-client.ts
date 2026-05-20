import { sessionStore } from "$lib/store/session"
import type { RunMode } from "$lib/run-mode"
import { normalizeContent, type Asset, type ImagePart } from "$lib/types/chat"
import type { LocalChatMessage, ReactionType } from "$lib/chat-view"

const COMPACT_SENTINEL = "\n__COMPACT__:"
const ERROR_SENTINEL = "\n__ERROR__:"
const CONTEXT_USAGE_SENTINEL = "\n__CONTEXT__:"
const STREAM_SENTINELS = [COMPACT_SENTINEL, ERROR_SENTINEL, CONTEXT_USAGE_SENTINEL]
const SENTINEL_OVERLAP = Math.max(...STREAM_SENTINELS.map((sentinel) => sentinel.length))

export interface ChatContextUsage {
	model?: string
	requestIndex?: number
	promptTokens?: number
	completionTokens?: number
	totalTokens: number
}

export interface LoadedChatState {
	messages: LocalChatMessage[]
	reactions: Record<number, ReactionType>
}

export interface ChatRunRequest {
	messages: LocalChatMessage[]
	sessionId: string
	temperature: number
	mode: RunMode
	agentId?: string | null
}

export interface ChatRunStream {
	body: ReadableStream<Uint8Array>
	runId: string | null
	assistantMessageId: number | null
}

export type ChatStreamResult =
	| { type: "message"; text: string }
	| { type: "compact"; visibleText: string; payload: string }
	| { type: "error"; visibleText: string; error: string }
	| { type: "empty" }

export class ChatRequestError extends Error {
	constructor(message: string) {
		super(message)
		this.name = "ChatRequestError"
	}
}

export async function loadMessagesAndReactions(sessionId: string): Promise<LoadedChatState> {
	const [loaded, reactionMap] = await Promise.all([
		sessionStore.loadMessages(sessionId),
		fetch(`/api/sessions/${encodeURIComponent(sessionId)}/reactions`).then((response) => response.ok ? response.json() : {}),
	])
	return {
		messages: loaded.map((message) => ({
			id: message.id,
			role: message.role as "user" | "assistant",
			content: normalizeContent(message.content),
		})),
		reactions: reactionMap as Record<number, ReactionType>,
	}
}

export async function startChatRun(request: ChatRunRequest, signal: AbortSignal): Promise<ChatRunStream> {
	const response = await fetch("/api/chat", {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({
			messages: request.messages,
			sessionId: request.sessionId,
			temperature: request.temperature,
			mode: request.mode,
			...(request.agentId ? { agentId: request.agentId } : {}),
		}),
		signal,
	})
	return await expectChatStream(response)
}

export async function reconnectChatRun(sessionId: string, signal: AbortSignal): Promise<ChatRunStream | null> {
	const response = await fetch(`/api/chat?sessionId=${encodeURIComponent(sessionId)}`, { signal })
	if (response.status === 204) return null
	if (!response.ok || !response.body) return null
	return readChatStreamHeaders(response)
}

export async function stopChatRun(sessionId: string, runId: string | null): Promise<void> {
	const query = runId ? `runId=${encodeURIComponent(runId)}` : `sessionId=${encodeURIComponent(sessionId)}`
	await fetch(`/api/chat?${query}`, { method: "DELETE" })
}

export async function uploadImageFiles(files: FileList): Promise<ImagePart[]> {
	const uploaded: ImagePart[] = []
	for (const file of Array.from(files)) {
		const form = new FormData()
		form.set("file", file)
		form.set("source", "upload")
		const response = await fetch("/api/assets", { method: "POST", body: form })
		if (!response.ok) throw new Error(await response.text())
		const asset: Asset = await response.json()
		uploaded.push(assetToImagePart(asset))
	}
	return uploaded
}

export async function toggleMessageReaction(
	messageId: number,
	current: ReactionType | undefined,
	next: ReactionType,
): Promise<ReactionType | null | undefined> {
	if (current === next) {
		const response = await fetch(`/api/messages/${messageId}/reaction`, { method: "DELETE" })
		return response.ok ? null : undefined
	}

	const response = await fetch(`/api/messages/${messageId}/reaction`, {
		method: "PUT",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({ type: next }),
	})
	return response.ok ? next : undefined
}

export async function readChatStream(
	body: ReadableStream<Uint8Array>,
	options: {
		isActive?: () => boolean
		onVisibleText?: (text: string) => void
		onContextUsage?: (usage: ChatContextUsage) => void
	} = {},
): Promise<ChatStreamResult> {
	const reader = body.getReader()
	const decoder = new TextDecoder()
	let content = ""
	let sentinelKind: "compact" | "error" | null = null
	let sentinelIdx = -1
	let visibleEnd = 0

	while (true) {
		const { done, value } = await reader.read()
		if (done) break
		if (options.isActive && !options.isActive()) break
		const previousLength = content.length
		content += decoder.decode(value, { stream: true })
		content = consumeContextUsageSentinels(content, options.onContextUsage)
		if (sentinelIdx === -1) {
			const scanFrom = Math.max(0, Math.min(previousLength, content.length) - SENTINEL_OVERLAP)
			const compactAt = content.indexOf(COMPACT_SENTINEL, scanFrom)
			const errorAt = content.indexOf(ERROR_SENTINEL, scanFrom)
			if (compactAt !== -1 && (errorAt === -1 || compactAt < errorAt)) {
				sentinelKind = "compact"
				sentinelIdx = compactAt
			} else if (errorAt !== -1) {
				sentinelKind = "error"
				sentinelIdx = errorAt
			}
			visibleEnd = sentinelIdx === -1 ? content.length : sentinelIdx
		}
		options.onVisibleText?.(content.slice(0, safeVisibleEnd(content, visibleEnd)))
	}

	content += decoder.decode()
	content = consumeContextUsageSentinels(content, options.onContextUsage)
	if (!content) return { type: "empty" }
	if (sentinelKind === "compact") {
		return {
			type: "compact",
			visibleText: content.slice(0, sentinelIdx),
			payload: content.slice(sentinelIdx + COMPACT_SENTINEL.length).trim(),
		}
	}
	if (sentinelKind === "error") {
		return {
			type: "error",
			visibleText: content.slice(0, sentinelIdx),
			error: content.slice(sentinelIdx + ERROR_SENTINEL.length).trim(),
		}
	}
	return { type: "message", text: content }
}

function consumeContextUsageSentinels(
	content: string,
	onContextUsage?: (usage: ChatContextUsage) => void,
): string {
	let output = ""
	let cursor = 0
	while (true) {
		const at = content.indexOf(CONTEXT_USAGE_SENTINEL, cursor)
		if (at === -1) break
		const payloadStart = at + CONTEXT_USAGE_SENTINEL.length
		const payloadEnd = content.indexOf("\n", payloadStart)
		if (payloadEnd === -1) break
		output += content.slice(cursor, at)
		const usage = decodeContextUsage(content.slice(payloadStart, payloadEnd))
		if (usage) onContextUsage?.(usage)
		cursor = payloadEnd + 1
	}
	return output + content.slice(cursor)
}

function safeVisibleEnd(content: string, visibleEnd: number): number {
	let end = visibleEnd
	const visible = content.slice(0, end)
	for (const sentinel of STREAM_SENTINELS) {
		for (let length = 2; length < sentinel.length; length++) {
			if (visible.endsWith(sentinel.slice(0, length))) {
				end = Math.min(end, visible.length - length)
			}
		}
	}
	return end
}

function decodeContextUsage(payload: string): ChatContextUsage | null {
	try {
		const parsed = JSON.parse(atob(payload)) as Record<string, unknown>
		const totalTokens = numericTokenCount(parsed.totalTokens)
		if (totalTokens === null) return null
		return {
			...(typeof parsed.model === "string" ? { model: parsed.model } : {}),
			...(numericTokenCount(parsed.requestIndex) !== null ? { requestIndex: numericTokenCount(parsed.requestIndex)! } : {}),
			...(numericTokenCount(parsed.promptTokens) !== null ? { promptTokens: numericTokenCount(parsed.promptTokens)! } : {}),
			...(numericTokenCount(parsed.completionTokens) !== null ? { completionTokens: numericTokenCount(parsed.completionTokens)! } : {}),
			totalTokens,
		}
	} catch {
		return null
	}
}

function numericTokenCount(value: unknown): number | null {
	return typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.floor(value) : null
}

async function expectChatStream(response: Response): Promise<ChatRunStream> {
	if (!response.ok) throw new ChatRequestError(await response.text())
	if (!response.body) throw new ChatRequestError("empty response body")
	return readChatStreamHeaders(response)
}

function readChatStreamHeaders(response: Response): ChatRunStream {
	const body = response.body
	if (!body) throw new ChatRequestError("empty response body")
	const assistantMessageId = Number(response.headers.get("X-Assistant-Message-Id") ?? "")
	return {
		body,
		runId: response.headers.get("X-Chat-Run-Id"),
		assistantMessageId: Number.isFinite(assistantMessageId) && assistantMessageId > 0 ? assistantMessageId : null,
	}
}

function assetToImagePart(asset: Asset): ImagePart {
	return {
		type: "image",
		assetId: asset.id,
		mimeType: asset.mimeType,
		filename: asset.filename,
		url: asset.url,
		width: asset.width ?? null,
		height: asset.height ?? null,
		sizeBytes: asset.sizeBytes,
		source: "upload",
	}
}
