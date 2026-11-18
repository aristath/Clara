import defaults from "../../../../packages/settings/defaults.json" with { type: "json" }
import { isSpeechSettings } from "./speech.js"
export const MCP_SERVER_TITLE_MAX_LENGTH = 120
export const MCP_SERVER_DESCRIPTION_MAX_LENGTH = 500
export const DEFAULT_URL_SUMMARIZER_BASE_URL = defaults.urlSummarizerBaseUrl
export const DEFAULT_BROWSER_SEARCH_BASE_URL = defaults.browserSearchBaseUrl
export const DEFAULT_PRESENCE_CONTEXT_MESSAGES = defaults.presenceContextMessages
export function textContent(text) {
	return { version: 1, parts: text ? [{ type: "text", text }] : [] }
}
export function normalizeContent(value) {
	if (typeof value === "string") return parseStoredContent(value)
	if (value && typeof value === "object" && Array.isArray(value.parts)) {
		const parts = normalizeParts(value.parts)
		const hasExternalContext = parts.some((p) => p.type === "external_context")
		const hasToolParts = parts.some((p) => p.type === "tool_call" || p.type === "tool_result")
		return { version: hasExternalContext ? 3 : hasToolParts ? 2 : 1, parts }
	}
	return textContent("")
}
export function parseStoredContent(value) {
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
export function serializeContent(content) {
	if (typeof content === "string") return JSON.stringify(textContent(content))
	return JSON.stringify(normalizeContent(content))
}
export function contentText(content) {
	return content.parts
		.filter((part) => part.type === "text")
		.map((part) => part.text)
		.join("")
}
export function messageHasContent(content) {
	return content.parts.some((part) => part.type !== "text" || part.text.trim().length > 0)
}
export function displayText(content) {
	const parts = content.parts
		// Structured tool and external-context parts have dedicated disclosures in the UI.
		.filter((part) => part.type !== "tool_call" && part.type !== "tool_result" && part.type !== "external_context")
		.map((part) => {
			if (part.type === "text") return part.text
			const label = (part.type === "image" ? part.alt : undefined) || part.filename || part.type
			return `[${part.type === "audio" ? "Audio" : part.type === "video" ? "Video" : "Image"}: ${label}]`
		})
	return parts.join("\n").trim()
}
function normalizeParts(parts) {
	const normalized = []
	for (const part of parts) {
		if (!part || typeof part !== "object") continue
		const raw = part
		if (raw.type === "text") {
			normalized.push({
				type: "text",
				text: typeof raw.text === "string" ? raw.text : String(raw.text ?? ""),
				...(raw.source === "speech" ? { source: "speech" } : {}),
				...(raw.source === "speech" && Array.isArray(raw.transcriptions)
					? {
							transcriptions: raw.transcriptions.flatMap((item) => {
								if (!item || typeof item !== "object") return []
								const record = item
								if (
									typeof record.deviceId !== "string" ||
									typeof record.label !== "string" ||
									typeof record.text !== "string" ||
									(record.error !== undefined && typeof record.error !== "string")
								)
									return []
								return [
									{
										deviceId: record.deviceId,
										label: record.label,
										text: record.text,
										...(typeof record.error === "string" ? { error: record.error } : {}),
									},
								]
							}),
						}
					: {}),
			})
		}
		if (raw.type === "tool_call" && typeof raw.id === "string" && typeof raw.name === "string") {
			normalized.push({
				type: "tool_call",
				id: raw.id,
				name: raw.name,
				args: raw.args ?? {},
			})
		}
		if (raw.type === "tool_result" && typeof raw.id === "string" && typeof raw.name === "string") {
			normalized.push({
				type: "tool_result",
				id: raw.id,
				name: raw.name,
				result: typeof raw.result === "string" ? raw.result : String(raw.result ?? ""),
				isError: raw.isError === true ? true : undefined,
			})
		}
		if (raw.type === "external_context" && typeof raw.source === "string") {
			normalized.push({
				type: "external_context",
				source: raw.source,
				label: typeof raw.label === "string" && raw.label.trim() ? raw.label : "External context",
				uri: typeof raw.uri === "string" ? raw.uri : undefined,
				...(typeof raw.mimeType === "string" ? { mimeType: raw.mimeType } : {}),
				...(typeof raw.sizeBytes === "number" && Number.isFinite(raw.sizeBytes)
					? { sizeBytes: raw.sizeBytes }
					: {}),
				text: typeof raw.text === "string" ? raw.text : "",
				capturedAt: typeof raw.capturedAt === "number" && Number.isFinite(raw.capturedAt) ? raw.capturedAt : 0,
				untrusted: true,
			})
		}
		if (
			raw.type === "audio" &&
			typeof raw.assetId === "string" &&
			raw.assetId.trim() &&
			typeof raw.mimeType === "string" &&
			raw.mimeType.startsWith("audio/")
		) {
			normalized.push({
				type: "audio",
				assetId: raw.assetId,
				mimeType: raw.mimeType,
				filename: typeof raw.filename === "string" ? raw.filename : "speech.wav",
				url: isSpeechSettings(raw.speech) ? undefined : `/api/assets/${encodeURIComponent(raw.assetId)}`,
				transcript: typeof raw.transcript === "string" ? raw.transcript : undefined,
				sizeBytes: typeof raw.sizeBytes === "number" ? raw.sizeBytes : null,
				source: raw.source === "generated" || raw.source === "tool" ? raw.source : undefined,
				...(isSpeechSettings(raw.speech) ? { speech: raw.speech } : {}),
			})
		}
		if (
			(raw.type === "image" ||
				(raw.type === "video" && typeof raw.mimeType === "string" && raw.mimeType.startsWith("video/"))) &&
			typeof raw.assetId === "string"
		) {
			normalized.push({
				type: raw.type,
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
function isImageSource(value) {
	return value === "upload" || value === "camera" || value === "generated" || value === "tool"
}
