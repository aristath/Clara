import { contentText, normalizeContent, type ExternalContextPart } from "$lib/types/chat"
import { getAssetDataUrl, getAssetLocalPath } from "./assets"
import { inspectWorkspaceFile } from "$lib/server/files/workspace"
import {
	formatToolCallTrace,
	formatToolResultTrace,
	isTemporalVisualMimeType,
	modelCapabilitiesFor,
	modelSupportsMultimodalInput,
	stripToolTraceBlocks,
	type ToolCallPart,
	type ToolResultPart,
} from "@clara/shared"
import { llmString } from "../llm/strings"
import { limitToolResultText } from "../tools/output-limit"
import type OpenAI from "openai"

export interface IncomingChatMessage {
	id?: number
	role: "user" | "assistant"
	content: unknown
}

export { modelSupportsMultimodalInput }

interface VllmVideoContentPart {
	type: "video_url"
	video_url: { url: string }
}

interface ToOpenAIMessageOptions {
	model?: string | null
	nativeVideoUrl?: (context: ExternalContextPart) => Promise<string | null>
}

export function stripToolAnnotations(text: string): string {
	return stripToolTraceBlocks(text)
}

export function messageParamText(message: OpenAI.Chat.ChatCompletionMessageParam): string {
	const content = "content" in message ? message.content : null
	if (typeof content === "string") return content
	if (Array.isArray(content)) {
		return content
			.map((part) => {
				if (part.type === "text") return part.text
				if (part.type === "image_url") return llmString("chat.image_attachment_placeholder")
				if ("video_url" in part) return "[Attached video]"
				return ""
			})
			.filter(Boolean)
			.join("\n")
	}
	return ""
}

export async function toOpenAIMessage(
	message: IncomingChatMessage,
	options: ToOpenAIMessageOptions = {},
): Promise<OpenAI.Chat.ChatCompletionMessageParam> {
	const content = normalizeContent(message.content)
	if (message.role === "assistant") {
		const text = stripToolAnnotations(contentText(content))
		return { role: "assistant", content: text || null }
	}

	const contexts = content.parts.filter((part): part is ExternalContextPart => part.type === "external_context")
	const contextNote = externalContextNote(contexts)
	const hasImages = content.parts.some((part) => part.type === "image")
	const nativeVideos = (
		await Promise.all(contexts.map((context) => (options.nativeVideoUrl ?? nativeVideoUrl)(context)))
	).filter((url): url is string => Boolean(url))
	if (!hasImages && nativeVideos.length === 0) {
		const text = contentText(content)
		return { role: "user", content: [contextNote, text].filter(Boolean).join("\n\n") }
	}

	// Resolve image data URLs in parallel — sequential awaits would re-read the
	// disk one image at a time on every chat turn for messages with N images.
	const resolved = await Promise.all(
		content.parts.map(async (part) => {
			if (part.type === "image") {
				return { part, dataUrl: await getAssetDataUrl(part.assetId) }
			}
			return { part, dataUrl: null }
		}),
	)

	const parts: (OpenAI.Chat.ChatCompletionContentPart | VllmVideoContentPart)[] = []
	const imageNotes: string[] = []
	for (const { part, dataUrl } of resolved) {
		if (part.type === "text" && part.text.trim()) {
			parts.push({ type: "text", text: part.text })
		}
		if (part.type === "image" && dataUrl) {
			const path = getAssetLocalPath(part.assetId)
			imageNotes.push(
				llmString("chat.image_note_item", {
					filename: part.filename,
					asset_id: part.assetId,
					local_path: path,
					url: part.url ?? `/api/assets/${part.assetId}`,
				}),
			)
			if (isTemporalVisualMimeType(part.mimeType)) {
				parts.push({ type: "video_url", video_url: { url: dataUrl } })
			} else {
				parts.push({ type: "image_url", image_url: { url: dataUrl } })
			}
		}
	}
	if (imageNotes.length > 0) {
		const nativeImageNote = modelSupportsMultimodalInput(options.model) ? llmString("chat.native_image_note") : ""
		parts.unshift({
			type: "text",
			text: llmString("chat.attached_image_note", {
				image_notes: imageNotes.join("\n"),
				native_image_note: nativeImageNote,
			}),
		})
	}
	if (contextNote) parts.unshift({ type: "text", text: contextNote })
	for (const url of nativeVideos) {
		parts.push({ type: "video_url", video_url: { url } })
	}
	if (parts.length === 0) parts.push({ type: "text", text: llmString("chat.inspect_attached_image") })
	return { role: "user", content: parts as OpenAI.Chat.ChatCompletionContentPart[] }
}

async function nativeVideoUrl(context: ExternalContextPart): Promise<string | null> {
	if (!context.uri?.startsWith("@/")) return null
	try {
		const file = await inspectWorkspaceFile(context.uri)
		if (!isTemporalVisualMimeType(file.mimeType)) return null
		const configuredBaseValue = process.env.CLARA_INTERNAL_MEDIA_BASE_URL?.trim()
		const configuredBase = configuredBaseValue?.length ? configuredBaseValue : undefined
		const configuredPort = Number(process.env.PORT)
		const internalPort = Number.isFinite(configuredPort) && configuredPort > 0 ? configuredPort : 3000
		const base = (configuredBase ?? `http://127.0.0.1:${internalPort}`).replace(/\/$/, "")
		return `${base}/api/chat/media?path=${encodeURIComponent(file.path)}`
	} catch {
		return null
	}
}

function externalContextNote(contexts: ExternalContextPart[]): string {
	if (contexts.length === 0) return ""
	const serialized = JSON.stringify(
		contexts.map(({ source, label, packageName, uri, mimeType, sizeBytes, text, capturedAt }) => ({
			source,
			label,
			packageName,
			uri,
			mimeType,
			sizeBytes,
			text,
			capturedAt,
		})),
	)
	return llmString("chat.external_context_note", { contexts: serialized })
}

// Never emit an empty assistant message: strict providers (e.g. Mistral) reject
// content:null with no tool_calls. Legacy tool-only turns whose text traces
// stripped to nothing fall back to this note.
const EMPTY_ASSISTANT_FALLBACK = "(performed a tool call)"

function stringifyToolArgs(args: unknown): string {
	if (typeof args === "string") return args || "{}"
	try {
		return JSON.stringify(args ?? {})
	} catch {
		return "{}"
	}
}

/**
 * Project one stored message into the provider wire format. A user message
 * maps 1:1. An assistant turn carrying structured tool parts expands into an
 * assistant message with native `tool_calls` plus one `tool` message per
 * result (when the model supports native tools), or a single text-rendered
 * assistant message otherwise. This is the single place the canonical content
 * model is translated to the LLM wire shape.
 */
export async function toWireMessages(
	message: IncomingChatMessage,
	options: ToOpenAIMessageOptions = {},
): Promise<OpenAI.Chat.ChatCompletionMessageParam[]> {
	if (message.role !== "assistant") {
		return [await toOpenAIMessage(message, options)]
	}
	return assistantWireMessages(message, options)
}

/**
 * Project a stored message for compaction planning and summary input without
 * reading image bytes from disk. Images retain both a textual label for the
 * summary and an image-shaped placeholder so recent-tail budgeting still
 * charges the normal multimodal allowance.
 */
export function toCompactionWireMessages(
	message: IncomingChatMessage,
	options: ToOpenAIMessageOptions = {},
): OpenAI.Chat.ChatCompletionMessageParam[] {
	if (message.role === "assistant") return assistantWireMessages(message, options)

	const content = normalizeContent(message.content)
	const contexts = content.parts.filter((part): part is ExternalContextPart => part.type === "external_context")
	const parts: (OpenAI.Chat.ChatCompletionContentPart | VllmVideoContentPart)[] = []
	const contextNote = externalContextNote(contexts)
	if (contextNote) parts.push({ type: "text", text: contextNote })
	for (const part of content.parts) {
		if (part.type === "text" && part.text.trim()) parts.push({ type: "text", text: part.text })
		if (part.type === "image") {
			const label = part.alt?.trim() ? part.alt : part.filename.trim() ? part.filename : "image"
			if (isTemporalVisualMimeType(part.mimeType)) {
				parts.push({ type: "text", text: `[Temporal visual: ${label}]` })
				parts.push({ type: "video_url", video_url: { url: `clara-compaction:${part.assetId}` } })
			} else {
				parts.push({ type: "text", text: `[Image: ${label}]` })
				parts.push({ type: "image_url", image_url: { url: `clara-compaction:${part.assetId}` } })
			}
		}
		if (part.type === "external_context" && isTemporalVisualMimeType(part.mimeType)) {
			parts.push({ type: "text", text: `[Temporal visual: ${part.label}]` })
			parts.push({ type: "video_url", video_url: { url: `clara-compaction:${part.uri ?? part.label}` } })
		}
	}
	if (parts.length === 0) parts.push({ type: "text", text: "" })
	return [{ role: "user", content: parts as OpenAI.Chat.ChatCompletionContentPart[] }]
}

function assistantWireMessages(
	message: IncomingChatMessage,
	options: ToOpenAIMessageOptions,
): OpenAI.Chat.ChatCompletionMessageParam[] {
	const content = normalizeContent(message.content)
	const text = stripToolAnnotations(contentText(content))
	const toolCalls = content.parts.filter((p): p is ToolCallPart => p.type === "tool_call")
	const toolResults = content.parts.filter((p): p is ToolResultPart => p.type === "tool_result")
	const resultIds = new Set(toolResults.map((result) => result.id))
	const callIds = new Set(toolCalls.map((call) => call.id))
	const completeCalls = toolCalls.filter((call) => resultIds.has(call.id))
	const completeResults = toolResults.filter((result) => callIds.has(result.id))
	const incompleteTrace = [
		...toolCalls.filter((call) => !resultIds.has(call.id)).map((call) => formatToolCallTrace(call.name, call.args)),
		...toolResults
			.filter((result) => !callIds.has(result.id))
			.map((result) => formatToolResultTrace(result.name, limitToolResultText(result.result))),
	].join("")

	if (completeCalls.length === 0) {
		return [
			{
				role: "assistant",
				content: [text, incompleteTrace].filter(Boolean).join("") || EMPTY_ASSISTANT_FALLBACK,
			},
		]
	}

	if (modelCapabilitiesFor(options.model).tools) {
		const assistant: OpenAI.Chat.ChatCompletionAssistantMessageParam = {
			role: "assistant",
			content: [text, incompleteTrace].filter(Boolean).join("") || null,
			tool_calls: completeCalls.map((call) => ({
				id: call.id,
				type: "function",
				function: { name: call.name, arguments: stringifyToolArgs(call.args) },
			})),
		}
		const toolMessages: OpenAI.Chat.ChatCompletionToolMessageParam[] = completeResults.map((r) => ({
			role: "tool",
			tool_call_id: r.id,
			content: limitToolResultText(r.result),
		}))
		return [assistant, ...toolMessages]
	}

	// Text-rendered fallback: fold the tool round into readable prose so models
	// without native tool support still see the calls and their results.
	const rendered = [
		text,
		...toolCalls.map((c) => formatToolCallTrace(c.name, c.args)),
		...toolResults.map((r) => formatToolResultTrace(r.name, limitToolResultText(r.result))),
	]
		.filter(Boolean)
		.join("")
	return [{ role: "assistant", content: rendered || EMPTY_ASSISTANT_FALLBACK }]
}
