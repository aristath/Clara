import { type Asset, type ChatAttachmentPart, type ImagePart, type MessageContent } from "./types.js"
/** MIME types that should use the model's temporal visual input rather than still-image input. */
export declare function isTemporalVisualMimeType(mimeType: string | null | undefined): boolean
export declare function setTextPart(content: MessageContent, text: string): MessageContent
export declare function messageContentFromTextAndImages(text: string, images?: readonly ImagePart[]): MessageContent
export declare function messageContentFromTextAndAttachments(
	text: string,
	attachments?: readonly ChatAttachmentPart[],
): MessageContent
export declare function imagePartFromAsset(
	asset: Asset,
	options?: {
		source?: ImagePart["source"]
		urlForAsset?: (assetId: string) => string
	},
): ImagePart
export declare function assistantContentFromText(
	text: string,
	loadImagePart?: typeof imagePartFromAssetMarkdown,
): Promise<MessageContent>
export declare function imagePartFromAssetMarkdown(
	assetId: string,
	url: string,
	alt: string,
	fetcher?: typeof fetch,
): Promise<ImagePart | null>
