import { sessionStore } from "$lib/store/session"
import type { RunMode } from "$lib/run-mode"
import { normalizeContent, type Asset, type ImagePart } from "$lib/types/chat"
import type { LocalChatMessage, ReactionType } from "$lib/chat-view"
import {
	parseChatStreamLine,
	STRUCTURED_CHAT_STREAM_HEADER,
	STRUCTURED_CHAT_STREAM_VALUE,
	type ChatContextUsage,
} from "$lib/chat-stream"

export type { ChatContextUsage } from "$lib/chat-stream"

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
	skillId?: string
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
		headers: {
			"Content-Type": "application/json",
			[STRUCTURED_CHAT_STREAM_HEADER]: STRUCTURED_CHAT_STREAM_VALUE,
		},
		body: JSON.stringify({
			messages: request.messages,
			sessionId: request.sessionId,
			temperature: request.temperature,
			mode: request.mode,
			...(request.agentId ? { agentId: request.agentId } : {}),
			...(request.skillId ? { skillId: request.skillId } : {}),
		}),
		signal,
	})
	return await expectChatStream(response)
}

export async function reconnectChatRun(sessionId: string, signal: AbortSignal): Promise<ChatRunStream | null> {
	const response = await fetch(`/api/chat?sessionId=${encodeURIComponent(sessionId)}`, {
		signal,
		headers: { [STRUCTURED_CHAT_STREAM_HEADER]: STRUCTURED_CHAT_STREAM_VALUE },
	})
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
		for (const line of lines) {
			consumeLine(line)
		}
	}

	buffer += decoder.decode()
	if (buffer.trim()) consumeLine(buffer)
	if (terminal) return terminal
	if (!sawEvent && !visibleText) return { type: "empty" }
	return { type: "message", text: visibleText }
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
