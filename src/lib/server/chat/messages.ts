import { contentText, normalizeContent } from "$lib/types/chat"
import { getAssetDataUrl, getAssetLocalPath } from "./assets"
import { modelSupportsMultimodalInput, stripToolTraceBlocks } from "@clara/shared"
import { llmString } from "../llm/strings"
import type OpenAI from "openai"

export interface IncomingChatMessage {
	role: "user" | "assistant"
	content: unknown
}

export { modelSupportsMultimodalInput }

interface ToOpenAIMessageOptions {
	model?: string | null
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

	const hasImages = content.parts.some((part) => part.type === "image")
	if (!hasImages) return { role: "user", content: contentText(content) }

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

	const parts: OpenAI.Chat.ChatCompletionContentPart[] = []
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
			parts.push({ type: "image_url", image_url: { url: dataUrl } })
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
	if (parts.length === 0) parts.push({ type: "text", text: llmString("chat.inspect_attached_image") })
	return { role: "user", content: parts }
}
