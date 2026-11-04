import runtime from "../core/runtime-config.ts"
import { normalizeContent, type ExternalContextPart, type MessagePart } from "$lib/types/chat"
import { getAsset, getAssetDataUrl, getAssetLocalPath } from "./assets"
import { inspectWorkspaceFile } from "$lib/server/files/workspace"
import { currentUserId } from "../core/users"
import { isTemporalVisualMimeType, modelCapabilitiesFor, modelSupportsMultimodalInput } from "@clara/shared"
import { llmString } from "../llm/strings"
import { limitToolResultText } from "../tools/output-limit"
import type OpenAI from "openai"
import { tagMessageReference, type MessageReference } from "./message-projection"
import { contextCall } from "./context-engine"
import { COMPACTED_CONTEXT, CONTEXT_SEGMENTS, type CompactSegment } from "./compact-view"
export interface IncomingChatMessage {
	[COMPACTED_CONTEXT]?: true
	[CONTEXT_SEGMENTS]?: CompactSegment[]
	id?: number
	created_at?: number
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
	/** Current stored conversation, supplied by the server, not inferred from content. */
	sessionId?: string
	/** Only the response selected for the New thought experiment. */
	preserveReasoning?: boolean
	/** Private/scheduler inputs are runtime observations, never human speech. */
	runtimeInput?: boolean | "inner_thought" | "private_branch"
	nativeVideoUrl?: (context: ExternalContextPart) => Promise<string | null>
}

export function messageParamText(message: OpenAI.Chat.ChatCompletionMessageParam): string {
	const content = message.content
	if (typeof content === "string") return content
	if (!Array.isArray(content)) return ""
	return content
		.map((part) =>
			part.type === "text"
				? part.text
				: part.type === "image_url"
					? llmString("chat.image_attachment_placeholder")
					: "video_url" in part
						? "[Attached video]"
						: "",
		)
		.filter(Boolean)
		.join("\n")
}

type Message = OpenAI.Chat.ChatCompletionMessageParam
interface MediaSlot {
	message: number
	part: number
	assetId?: string
	index?: number
	external?: number
}
interface Projection {
	messages: Message[]
	media: MediaSlot[]
}
interface ResolvedMedia {
	dataUrl?: string
	path?: string
	unavailable?: boolean
}

/** The adapter renders application templates; Go owns content ordering and projection. */
function project(
	message: IncomingChatMessage,
	options: ToOpenAIMessageOptions,
	mode: "planning" | "wire",
	resolved: ResolvedMedia[] = [],
	videos: string[] = [],
	normalized: MessagePart[] = normalizeContent(message.content).parts,
): Projection {
	const parts = normalized.map((part) => {
		// Its rendered context note already carries the document body.
		if (part.type === "external_context")
			return { type: part.type, label: part.label, uri: part.uri, mimeType: part.mimeType }
		if (part.type !== "tool_result") return part
		const bounded = limitToolResultText(part.result)
		return bounded === part.result ? part : { ...part, contextResult: bounded }
	})
	const contexts = normalized.filter((part): part is ExternalContextPart => part.type === "external_context")
	const unavailable: Record<number, string> = {}
	const imageNotes: string[] = []
	const available: Record<number, boolean> = {}
	for (const [index, media] of resolved.entries()) {
		const part = normalized[index]
		if (part.type !== "image" && part.type !== "video") continue
		if (media.unavailable)
			unavailable[index] = llmString("chat.unavailable_asset", {
				filename: part.filename,
				asset_id: part.assetId,
			})
		available[index] = Boolean(media.dataUrl && (part.type === "video" || media.path))
		if (part.type === "image" && media.dataUrl && media.path)
			imageNotes.push(
				llmString("chat.image_note_item", {
					filename: part.filename,
					asset_id: part.assetId,
					local_path: media.path,
					url: part.url ?? `/api/assets/${part.assetId}`,
				}),
			)
	}
	const reference: MessageReference | undefined =
		options.sessionId && message.id !== undefined && Number.isSafeInteger(message.id) && message.id > 0
			? {
					sessionId: options.sessionId,
					messageId: message.id,
					...(message.created_at !== undefined ? { createdAt: message.created_at } : {}),
					compacted: message[COMPACTED_CONTEXT] === true,
				}
			: undefined
	const projection = contextCall<Projection>("message-projection", [
		{
			role: message.role,
			parts,
			sourceText: typeof message.content === "string",
			segments: message[CONTEXT_SEGMENTS],
			reference,
			planning: mode === "planning",
			supportsTools: modelCapabilitiesFor(options.model).tools,
			preserveReasoning: options.preserveReasoning,
			runtimeInput: options.runtimeInput,
			available,
			nativeVideos: videos.map((_, index) => index),
			notes: {
				speech: speechInputNote(normalized),
				context: externalContextNote(contexts),
				unavailable,
				images: imageNotes.length
					? llmString("chat.attached_image_note", {
							image_notes: imageNotes.join("\n"),
							native_image_note: llmString("chat.native_image_note"),
						})
					: "",
				inspect: llmString("chat.inspect_attached_image"),
				imagePlaceholder: llmString("chat.image_attachment_placeholder"),
			},
		},
	])
	if (reference) for (const wire of projection.messages) tagMessageReference(wire, reference)
	return projection
}

/** Planning never resolves assets or reads attachment bytes. */
export function toPlanningWireMessages(message: IncomingChatMessage, options: ToOpenAIMessageOptions = {}): Message[] {
	return project(message, options, "planning").messages
}

async function materialize(message: IncomingChatMessage, options: ToOpenAIMessageOptions): Promise<Message[]> {
	const parts = normalizeContent(message.content).parts
	const contexts = parts.filter((part): part is ExternalContextPart => part.type === "external_context")
	const videos =
		message.role === "user"
			? (
					await Promise.all(contexts.map((context) => (options.nativeVideoUrl ?? nativeVideoUrl)(context)))
				).filter((url): url is string => Boolean(url))
			: []
	const resolved =
		message.role === "user"
			? await Promise.all(
					parts.map(async (part): Promise<ResolvedMedia> => {
						if (part.type !== "image" && part.type !== "video") return {}
						try {
							const path = getAssetLocalPath(part.assetId)
							return { path, dataUrl: await getAssetDataUrl(part.assetId) }
						} catch (error) {
							if (!missingAsset(error)) throw error
							return { unavailable: true }
						}
					}),
				)
			: []
	const projection = project(message, options, "wire", resolved, videos, parts)
	await resolveMedia(projection, resolved, videos)
	return projection.messages
}

export async function toWireMessages(
	message: IncomingChatMessage,
	options: ToOpenAIMessageOptions = {},
): Promise<Message[]> {
	return materialize(message, options)
}

/** Slots are emitted only for native-created media parts, never parsed from participant text. */
async function resolveMedia(projection: Projection, resolved: ResolvedMedia[] = [], videos: string[] = []) {
	await Promise.all(
		projection.media.map(async (slot) => {
			const message = projection.messages[slot.message]
			const parts = message.content as (OpenAI.Chat.ChatCompletionContentPart | VllmVideoContentPart)[]
			const part = parts[slot.part]
			let url: string | undefined
			try {
				url =
					slot.index !== undefined
						? resolved[slot.index].dataUrl
						: slot.external !== undefined
							? videos[slot.external]
							: await getAssetDataUrl(slot.assetId!)
			} catch (error) {
				if (!missingAsset(error)) throw error
				parts[slot.part] = { type: "text", text: `Tool media ${slot.assetId} is no longer available.` }
				return
			}
			if (part.type === "video_url") part.video_url.url = url!
			else if (part.type === "image_url") part.image_url.url = url!
		}),
	)
}
function missingAsset(error: unknown): boolean {
	const code = (error as NodeJS.ErrnoException).code
	return code === "ASSET_NOT_FOUND" || code === "ENOENT"
}

export async function toolMediaMessages(parts: readonly { assetId: string; alt?: string }[]): Promise<Message[]> {
	const media = parts.flatMap((part) => {
		const mime = getAsset(part.assetId)?.mimeType
		return mime && (mime.startsWith("image/") || isTemporalVisualMimeType(mime))
			? [{ ...part, type: isTemporalVisualMimeType(mime) ? "video" : "image" }]
			: []
	})
	if (!media.length) return []
	const projection = contextCall<Projection>("message-projection", [{ toolMedia: true, parts: media }])
	await resolveMedia(projection)
	return projection.messages
}

async function nativeVideoUrl(context: ExternalContextPart): Promise<string | null> {
	if (!context.uri?.startsWith("@/")) return null
	try {
		const file = await inspectWorkspaceFile(context.uri)
		if (!isTemporalVisualMimeType(file.mimeType)) return null
		const base = runtime.server.internalMediaBaseUrl.replace(/\/$/, "")
		return `${base}/api/chat/media?path=${encodeURIComponent(file.path)}&user=${encodeURIComponent(currentUserId())}`
	} catch {
		return null
	}
}

function speechInputNote(parts: { type: string; source?: string }[]): string {
	return parts.some((part) => part.type === "text" && part.source === "speech")
		? llmString("chat.speech_input_note")
		: ""
}

function externalContextNote(contexts: ExternalContextPart[]): string {
	if (contexts.length === 0) return ""
	const serialized = JSON.stringify(
		contexts.map(({ source, label, uri, mimeType, sizeBytes, text, capturedAt }) => ({
			source,
			label,
			uri,
			mimeType,
			sizeBytes,
			text,
			capturedAt,
		})),
	)
	return llmString("chat.external_context_note", { contexts: serialized })
}
