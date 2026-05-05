export type MessageRole = "user" | "assistant"

export interface TextPart {
	type: "text"
	text: string
}

export interface ImagePart {
	type: "image"
	assetId: string
	mimeType: string
	filename: string
	url?: string
	alt?: string
	width?: number | null
	height?: number | null
	sizeBytes?: number | null
	source?: "upload" | "camera" | "generated" | "tool"
}

export type MessagePart = TextPart | ImagePart

export interface MessageContent {
	version: 1
	parts: MessagePart[]
}

export interface ChatMessage {
	role: MessageRole
	content: MessageContent
	id?: number
}

export interface Asset {
	id: string
	filename: string
	mimeType: string
	sizeBytes: number
	url: string
	width?: number | null
	height?: number | null
	source?: string | null
	createdAt?: number
}

export function textContent(text: string): MessageContent {
	return { version: 1, parts: text ? [{ type: "text", text }] : [] }
}

export function normalizeContent(value: unknown): MessageContent {
	if (typeof value === "string") return parseStoredContent(value)
	if (value && typeof value === "object" && Array.isArray((value as { parts?: unknown }).parts)) {
		return {
			version: 1,
			parts: normalizeParts((value as { parts: unknown[] }).parts),
		}
	}
	return textContent("")
}

export function parseStoredContent(value: string): MessageContent {
	const trimmed = value.trim()
	if (trimmed.startsWith("{")) {
		try {
			return normalizeContent(JSON.parse(value))
		} catch {
			// Preserve malformed stored rows as visible text instead of dropping them.
		}
	}
	return textContent(value)
}

export function serializeContent(content: MessageContent | string): string {
	if (typeof content === "string") return JSON.stringify(textContent(content))
	return JSON.stringify(normalizeContent(content))
}

export function contentText(content: MessageContent): string {
	return content.parts
		.filter((part): part is TextPart => part.type === "text")
		.map((part) => part.text)
		.join("")
}

export function displayText(content: MessageContent): string {
	const parts = content.parts.map((part) => {
		if (part.type === "text") return part.text
		const label = part.alt || part.filename || "image"
		return `[Image: ${label}]`
	})
	return parts.join("\n").trim()
}

function normalizeParts(parts: unknown[]): MessagePart[] {
	const normalized: MessagePart[] = []
	for (const part of parts) {
		if (!part || typeof part !== "object") continue
		const raw = part as Record<string, unknown>
		if (raw.type === "text") {
			normalized.push({ type: "text", text: typeof raw.text === "string" ? raw.text : String(raw.text ?? "") })
		}
		if (raw.type === "image" && typeof raw.assetId === "string") {
			normalized.push({
				type: "image",
				assetId: raw.assetId,
				mimeType: typeof raw.mimeType === "string" ? raw.mimeType : "application/octet-stream",
				filename: typeof raw.filename === "string" ? raw.filename : "image",
				url: typeof raw.url === "string" ? raw.url : `/api/assets/${raw.assetId}`,
				alt: typeof raw.alt === "string" ? raw.alt : undefined,
				width: typeof raw.width === "number" ? raw.width : null,
				height: typeof raw.height === "number" ? raw.height : null,
				sizeBytes: typeof raw.sizeBytes === "number" ? raw.sizeBytes : null,
				source: isImageSource(raw.source) ? raw.source : undefined,
			})
		}
	}
	return normalized
}

function isImageSource(value: unknown): value is ImagePart["source"] {
	return value === "upload" || value === "camera" || value === "generated" || value === "tool"
}
