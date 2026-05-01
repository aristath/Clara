import { contentText, normalizeContent } from "$lib/types/chat"
import { getAssetDataUrl, getAssetLocalPath } from "$lib/server/assets"
import type OpenAI from "openai"

export type IncomingChatMessage = { role: "user" | "assistant"; content: unknown }

export function modelSupportsMultimodalInput(model?: string | null): boolean {
	const normalized = (model ?? "").trim().toLowerCase().replace(/\./g, "")
	return /^qwen35-35b-a3b(?:-|$)/.test(normalized)
		|| /^qwen36-35b-a3b(?:-|$)/.test(normalized)
		|| /^qwen36-27b(?:-|$)/.test(normalized)
}

interface ToOpenAIMessageOptions {
	model?: string | null
}

export function stripToolAnnotations(text: string): string {
	return text.replace(/\n?\[calling tools:[^\]]+\]\n?/g, "").trim()
}

export function messageParamText(message: OpenAI.Chat.ChatCompletionMessageParam): string {
	const content = "content" in message ? message.content : null
	if (typeof content === "string") return content
	if (Array.isArray(content)) {
		return content.map((part) => {
			if (part.type === "text") return part.text
			if (part.type === "image_url") return "[Image attachment]"
			return ""
		}).filter(Boolean).join("\n")
	}
	return ""
}

export async function toOpenAIMessage(message: IncomingChatMessage, options: ToOpenAIMessageOptions = {}): Promise<OpenAI.Chat.ChatCompletionMessageParam> {
	const content = normalizeContent(message.content)
	if (message.role === "assistant") {
		const text = stripToolAnnotations(contentText(content))
		return { role: "assistant", content: text || null }
	}

	const hasImages = content.parts.some((part) => part.type === "image")
	if (!hasImages) return { role: "user", content: contentText(content) }

	// Resolve image data URLs in parallel — sequential awaits would re-read the
	// disk one image at a time on every chat turn for messages with N images.
	const resolved = await Promise.all(content.parts.map(async (part) => {
		if (part.type === "image") {
			return { part, dataUrl: await getAssetDataUrl(part.assetId) }
		}
		return { part, dataUrl: null }
	}))

	const parts: OpenAI.Chat.ChatCompletionContentPart[] = []
	const imageNotes: string[] = []
	for (const { part, dataUrl } of resolved) {
		if (part.type === "text" && part.text.trim()) {
			parts.push({ type: "text", text: part.text })
		}
		if (part.type === "image" && dataUrl) {
			const path = getAssetLocalPath(part.assetId)
			imageNotes.push(`- ${part.filename}: assetId=${part.assetId}, local_path=${path}, url=${part.url ?? `/api/assets/${part.assetId}`}`)
			parts.push({ type: "image_url", image_url: { url: dataUrl } })
		}
	}
	if (imageNotes.length > 0) {
		const nativeImageNote = modelSupportsMultimodalInput(options.model)
			? "The selected model is configured for native image input; inspect the attached image directly when relevant.\n"
			: ""
		parts.unshift({
			type: "text",
			text: `Attached image files are available to your tools at these paths:\n${imageNotes.join("\n")}\n${nativeImageNote}Use these paths when editing images. Prefer edit_image for deterministic edits; use attach_image for images created by other tools or scripts.\n\n`,
		})
	}
	if (parts.length === 0) parts.push({ type: "text", text: "Please inspect the attached image." })
	return { role: "user", content: parts }
}
