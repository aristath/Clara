import { textContent, type Asset, type ChatAttachmentPart, type ImagePart, type MessageContent } from "./types.ts"

const IMAGE_SOURCES = new Set(["upload", "camera", "generated", "tool"])

/** MIME types that should use the model's temporal visual input rather than still-image input. */
export function isTemporalVisualMimeType(mimeType: string | null | undefined): boolean {
	const normalized = mimeType?.split(";", 1)[0]?.trim().toLowerCase() ?? ""
	return normalized.startsWith("video/") || normalized === "image/gif"
}

export function setTextPart(content: MessageContent, text: string): MessageContent {
	const next: MessageContent = {
		version: content.version,
		parts: content.parts.map((part) => (part.type === "text" ? { ...part } : part)),
	}
	const existing = next.parts.find((part): part is { type: "text"; text: string } => part.type === "text")
	if (existing) existing.text = text
	else next.parts.unshift({ type: "text", text })
	return next
}

export function messageContentFromTextAndImages(text: string, images: readonly ImagePart[] = []): MessageContent {
	return messageContentFromTextAndAttachments(text, images)
}

export function messageContentFromTextAndAttachments(
	text: string,
	attachments: readonly ChatAttachmentPart[] = [],
): MessageContent {
	return {
		version: attachments.some((part) => part.type === "external_context") ? 3 : 1,
		parts: [...(text ? [{ type: "text" as const, text }] : []), ...attachments],
	}
}

export function imagePartFromAsset(
	asset: Asset,
	options: {
		source?: ImagePart["source"]
		urlForAsset?: (assetId: string) => string
	} = {},
): ImagePart {
	return {
		type: "image",
		assetId: asset.id,
		mimeType: asset.mimeType,
		filename: asset.filename,
		url: asset.url || options.urlForAsset?.(asset.id),
		width: asset.width ?? null,
		height: asset.height ?? null,
		sizeBytes: asset.sizeBytes,
		source: options.source ?? imageSourceFromAsset(asset.source),
	}
}

export async function assistantContentFromText(
	text: string,
	loadImagePart = imagePartFromAssetMarkdown,
): Promise<MessageContent> {
	const regex = /!\[([^\]]*)\]\((\/api\/assets\/([^) \t\n]+))\)/g
	const matches = Array.from(text.matchAll(regex))
	const images = await Promise.all(matches.map((match) => loadImagePart(match[3], match[2], match[1])))
	const parts: MessageContent["parts"] = []
	let cursor = 0
	for (let i = 0; i < matches.length; i++) {
		const match = matches[i]
		const index = match.index ?? 0
		const before = text.slice(cursor, index)
		if (before) parts.push({ type: "text", text: before })
		parts.push(images[i] ?? { type: "text", text: match[0] })
		cursor = index + match[0].length
	}
	const tail = text.slice(cursor)
	if (tail) parts.push({ type: "text", text: tail })
	return parts.length > 0 ? { version: 1, parts } : textContent(text)
}

export async function imagePartFromAssetMarkdown(
	assetId: string,
	url: string,
	alt: string,
	fetcher: typeof fetch = fetch,
): Promise<ImagePart | null> {
	try {
		const res = await fetcher(`${url}?meta=1`)
		if (!res.ok) return null
		const asset = (await res.json()) as Asset
		return {
			type: "image",
			assetId: asset.id || assetId,
			mimeType: asset.mimeType,
			filename: asset.filename,
			url: asset.url,
			alt: alt || asset.filename,
			width: asset.width ?? null,
			height: asset.height ?? null,
			sizeBytes: asset.sizeBytes,
			source: "tool",
		}
	} catch {
		return null
	}
}

function imageSourceFromAsset(source: string | null | undefined): ImagePart["source"] {
	return IMAGE_SOURCES.has(source ?? "") ? (source as ImagePart["source"]) : "upload"
}
