import { basename } from "node:path"
import { access } from "node:fs/promises"
import { saveAssetFile, validAssetFilename } from "../chat/assets"
import { getAsset, getAssetLocalPath } from "../chat/assets"
import { extractVideoFrame, stitchVideos, type VideoFrame } from "../chat/video-frames"
import { mimeTypeFor } from "../files/workspace"
import {
	getAvailableAssetTags,
	getMedia,
	getMediaDetails,
	listMedia,
	mediaLabels,
	updateMedia,
} from "../chat/media-library"
import type { MediaLibraryItem, MediaLibraryOptions } from "@clara/shared"
import { isTemporalVisualMimeType } from "@clara/shared"
import {
	optionalBooleanArg,
	optionalFiniteNumberArg,
	optionalStringArg,
	requiredStringArg,
	type BuiltinTool,
} from "./types"

function pagination(value: unknown, field: string, fallback: number, max: number): number {
	const number = optionalFiniteNumberArg(value, field) ?? fallback
	if (!Number.isInteger(number) || number < (field === "limit" ? 1 : 0) || number > max)
		throw new Error(`${field} must be an integer from ${field === "limit" ? 1 : 0} to ${max}`)
	return number
}

const generationFields = [
	"datetime",
	"sha256",
	"tool",
	"prompt",
	"job_id",
	"backend_job_id",
	"session_id",
	"generation_parameters",
] as const
const mediaFields = [
	"id",
	"filename",
	"description",
	"people",
	"tags",
	"nsfw",
	"path",
	"url",
	"width",
	"height",
	"mimeType",
	"sizeBytes",
	"source",
	"createdAt",
	...generationFields,
] as const
const rankingFields = ["matched_keywords", "match_count"] as const
type MediaField = (typeof mediaFields)[number] | (typeof rankingFields)[number]
const fieldsSchema = {
	type: "array",
	minItems: 1,
	items: { type: "string", enum: [...mediaFields, "all"] },
	description: "",
}

function requestedFields(value: unknown, ranked = false): MediaField[] | undefined {
	const available = ranked ? [...mediaFields, ...rankingFields] : [...mediaFields]
	if (value === undefined) return undefined
	if (
		!Array.isArray(value) ||
		!value.length ||
		value.some((field) => typeof field !== "string" || ![...available, "all"].includes(field))
	)
		throw new Error('fields must be a nonempty array of media field names, or ["all"]')
	if (value.includes("all")) {
		if (value.length !== 1) throw new Error('Use ["all"] alone to select every field')
		return available
	}
	return [...new Set(value)] as MediaField[]
}

async function mediaResult(
	asset: MediaLibraryItem,
	fields: MediaField[],
	path?: string,
): Promise<Record<string, unknown>> {
	const data: Record<string, unknown> = {
		...asset,
		description: asset.description ?? "",
		people: asset.people ?? [],
		tags: asset.tags ?? [],
	}
	if (fields.some((field) => (generationFields as readonly string[]).includes(field)))
		Object.assign(data, await getMediaDetails(asset.id))
	else if (fields.includes("path")) data.path = path ?? (await getMedia(asset.id))?.path ?? null
	return Object.fromEntries(fields.map((field) => [field, data[field] ?? null]))
}

export const mediaTools: BuiltinTool[] = [
	{
		name: "view_video",
		definition: {
			type: "function",
			function: {
				name: "view_video",
				description: "",
				parameters: {
					type: "object",
					additionalProperties: false,
					required: ["asset_id"],
					properties: { asset_id: { type: "string", description: "" } },
				},
			},
		},
		execute: async (args, ctx) => {
			ctx?.signal?.throwIfAborted()
			const asset = getAsset(requiredStringArg(args.asset_id, "asset_id"))
			if (!asset || !isTemporalVisualMimeType(asset.mimeType))
				throw new Error("view_video requires an owned video or GIF asset")
			await access(getAssetLocalPath(asset.id))
			return {
				ok: true,
				text: `Video loaded for visual inspection: ${asset.filename} (asset_id: ${asset.id}).`,
				attachments: [{ assetId: asset.id, alt: asset.filename }],
			}
		},
	},
	{
		name: "media_stitch_videos",
		definition: {
			type: "function",
			function: {
				name: "media_stitch_videos",
				description: "",
				parameters: {
					type: "object",
					additionalProperties: false,
					required: ["ids"],
					properties: {
						ids: { type: "array", items: { type: "string", minLength: 1 }, minItems: 2, description: "" },
						include_audio: { type: "boolean", description: "" },
						filename: { type: "string", description: "" },
					},
				},
			},
		},
		execute: async (args, ctx) => {
			ctx?.signal?.throwIfAborted()
			if (
				!Array.isArray(args.ids) ||
				args.ids.length < 2 ||
				args.ids.some((id) => typeof id !== "string" || !id.trim())
			)
				throw new Error("ids must contain at least two video asset IDs in playback order")
			const filename = optionalStringArg(args.filename, "filename") ?? "movie.mp4"
			if (!validAssetFilename(filename) || !filename.toLowerCase().endsWith(".mp4"))
				throw new Error("filename must be an MP4 filename without a path")
			const result = await stitchVideos(
				args.ids as string[],
				optionalBooleanArg(args.include_audio, "include_audio") ?? true,
				filename,
				ctx?.signal,
			)
			const asset = getAsset(result.asset_id)!
			return {
				ok: true,
				text: `Movie saved from ${args.ids.length} clips in the requested order.`,
				data: { ...result, url: asset.url, path: getAssetLocalPath(asset.id), nsfw: asset.nsfw ?? false },
				attachments: [{ assetId: asset.id, alt: filename }],
			}
		},
	},
	{
		name: "media_extract_frames",
		definition: {
			type: "function",
			function: {
				name: "media_extract_frames",
				description: "",
				parameters: {
					type: "object",
					additionalProperties: false,
					required: ["id"],
					properties: {
						id: { type: "string", description: "" },
						frames: {
							type: "array",
							items: { type: "string", enum: ["first", "middle", "last"] },
							minItems: 1,
							maxItems: 3,
							uniqueItems: true,
							description: "",
						},
					},
				},
			},
		},
		execute: async (args, ctx) => {
			ctx?.signal?.throwIfAborted()
			const id = requiredStringArg(args.id, "id")
			const frames = args.frames === undefined ? ["first", "last"] : args.frames
			if (
				!Array.isArray(frames) ||
				!frames.length ||
				frames.length > 3 ||
				frames.some(
					(frame: unknown) => typeof frame !== "string" || !["first", "middle", "last"].includes(frame),
				) ||
				new Set(frames).size !== frames.length
			)
				throw new Error('frames must contain one to three distinct values: "first", "middle", "last"')
			const saved = []
			for (const frame of frames as VideoFrame[]) {
				const assetId = await extractVideoFrame(id, frame, ctx?.signal)
				const asset = getAsset(assetId)!
				saved.push({
					frame,
					asset_id: assetId,
					url: asset.url,
					path: getAssetLocalPath(assetId),
					width: asset.width,
					height: asset.height,
					nsfw: asset.nsfw ?? false,
				})
			}
			return {
				ok: true,
				text: `Extracted ${saved.length} video frames. These are saved PNG images; reuse their asset IDs or inspect them with view_image.`,
				data: { source_asset_id: id, frames: saved },
				attachments: saved.map((item) => ({ assetId: item.asset_id, alt: `${item.frame} video frame` })),
			}
		},
	},
	{
		name: "media_list",
		definition: {
			type: "function",
			function: {
				name: "media_list",
				description: "",
				parameters: {
					type: "object",
					additionalProperties: false,
					properties: {
						nsfw: { type: "boolean", description: "" },
						search: { type: "string", description: "" },
						tags: { type: "array", items: { type: "string" }, description: "" },
						people: { type: "array", items: { type: "string" }, description: "" },
						keywords: { type: "array", items: { type: "string" }, description: "" },
						fields: {
							...fieldsSchema,
							items: { type: "string", enum: [...mediaFields, ...rankingFields, "all"] },
						},
						kind: { type: "string", enum: ["all", "image", "audio", "video", "other"], description: "" },
						source: { type: "string", enum: ["all", "generated", "uploaded"], description: "" },
						limit: { type: "integer", minimum: 1, maximum: 100, description: "" },
						offset: { type: "integer", minimum: 0, description: "" },
					},
				},
			},
		},
		execute: async (args, ctx) => {
			ctx?.signal?.throwIfAborted()
			const kind = optionalStringArg(args.kind, "kind") ?? "all"
			const source = optionalStringArg(args.source, "source") ?? "all"
			if (!["all", "image", "audio", "video", "other"].includes(kind)) throw new Error("Invalid media kind")
			if (!["all", "generated", "uploaded"].includes(source)) throw new Error("Invalid media source")
			const keywords = mediaLabels(args.keywords, "keywords")
			const ranked = keywords.length > 0
			const fields =
				requestedFields(args.fields, ranked) ??
				(ranked ? ["id", "filename", ...rankingFields] : ["id", "filename"])
			const tags = mediaLabels(args.tags, "tags")
			const people = mediaLabels(args.people, "people")
			const limit = pagination(args.limit, "limit", ranked ? 10 : 48, 100)
			const offset = pagination(args.offset, "offset", 0, Number.MAX_SAFE_INTEGER)
			const page = await listMedia({
				nsfw: optionalBooleanArg(args.nsfw, "nsfw"),
				search: optionalStringArg(args.search, "search"),
				tags,
				people,
				keywords,
				kind: kind as MediaLibraryOptions["kind"],
				source: source as MediaLibraryOptions["source"],
				limit,
				offset,
			})
			return {
				ok: true,
				text: `Found ${page.total} media items; returned ${page.items.length}. Choose fields to retrieve other metadata, or use media_get for one item.`,
				data: {
					items: await Promise.all(page.items.map((asset) => mediaResult(asset, fields))),
					total: page.total,
					next_offset: offset + page.items.length < page.total ? offset + page.items.length : null,
				},
			}
		},
	},
	{
		name: "get_available_assets_tags",
		definition: {
			type: "function",
			function: {
				name: "get_available_assets_tags",
				description: "",
				parameters: {
					type: "object",
					additionalProperties: false,
					properties: { existing_tag: { type: "string", description: "" } },
					required: ["existing_tag"],
				},
			},
		},
		execute: async (args, ctx) => {
			ctx?.signal?.throwIfAborted()
			const existingTag = requiredStringArg(args.existing_tag, "existing_tag")
			const tags = await getAvailableAssetTags(existingTag)
			return { ok: true, text: `Found ${tags.length} available tags.`, data: { tags } }
		},
	},
	{
		name: "media_get",
		definition: {
			type: "function",
			function: {
				name: "media_get",
				description: "",
				parameters: {
					type: "object",
					additionalProperties: false,
					properties: {
						id: { type: "string", description: "" },
						include_generation: { type: "boolean", description: "" },
						fields: fieldsSchema,
					},
					required: ["id"],
				},
			},
		},
		execute: async (args, ctx) => {
			ctx?.signal?.throwIfAborted()
			const id = requiredStringArg(args.id, "id")
			const selected = requestedFields(args.fields)
			const includeGeneration = optionalBooleanArg(args.include_generation, "include_generation") ?? false
			const media = await getMedia(id)
			if (!media) return { ok: false, text: `Media '${id}' not found.`, data: { id } }
			const { asset, path } = media
			const defaults: MediaField[] = [
				"id",
				"filename",
				"description",
				"people",
				"tags",
				"path",
				"url",
				...(asset.width == null ? [] : ["width" as const]),
				...(asset.height == null ? [] : ["height" as const]),
			]
			if (includeGeneration)
				defaults.push("datetime", "tool", "prompt", "job_id", "session_id", "generation_parameters")
			return {
				ok: true,
				text: `Media details for ${asset.filename}.`,
				data: await mediaResult(asset, selected ?? defaults, path),
			}
		},
	},
	{
		name: "media_update",
		definition: {
			type: "function",
			function: {
				name: "media_update",
				description: "",
				parameters: {
					type: "object",
					additionalProperties: false,
					properties: {
						id: { type: "string", description: "" },
						nsfw: { type: "boolean", description: "" },
						description: { type: "string", description: "" },
						people: { type: "array", items: { type: "string" }, description: "" },
						tags: { type: "array", items: { type: "string" }, description: "" },
					},
					required: ["id"],
				},
			},
		},
		execute: async (args, ctx) => {
			ctx?.signal?.throwIfAborted()
			const id = requiredStringArg(args.id, "id")
			const metadata = {
				...(Object.hasOwn(args, "nsfw") ? { nsfw: args.nsfw } : {}),
				...(Object.hasOwn(args, "description") ? { description: args.description } : {}),
				...(Object.hasOwn(args, "people") ? { people: args.people } : {}),
				...(Object.hasOwn(args, "tags") ? { tags: args.tags } : {}),
			}
			const asset = await updateMedia(id, metadata)
			if (!asset) return { ok: false, text: `Media '${id}' not found.`, data: { id } }
			return {
				ok: true,
				text: `Updated metadata for ${asset.filename}.`,
				data: {
					id: asset.id,
					nsfw: asset.nsfw ?? false,
					description: asset.description ?? "",
					people: asset.people ?? [],
					tags: asset.tags ?? [],
				},
			}
		},
	},
	{
		name: "save_media",
		definition: {
			type: "function",
			function: {
				name: "save_media",
				description: "",
				parameters: {
					type: "object",
					properties: {
						path: { type: "string", description: "" },
						filename: { type: "string", description: "" },
					},
					required: ["path"],
				},
			},
		},
		execute: async ({ path, filename }, ctx) => {
			const source = requiredStringArg(path, "path")
			const name = validAssetFilename(filename === undefined ? basename(source) : filename)
			const asset = await saveAssetFile(source, name, mimeTypeFor(source), {
				tool: "save_media",
				job_id: ctx?.parentJobId ?? null,
				session_id: ctx?.sessionId ?? null,
				parameters: { path: source },
			})
			return {
				ok: true,
				text: `Saved [${asset.filename}](${asset.url}) to the media library (asset_id: ${asset.id}).`,
				data: { ...asset },
				artifacts: [{ type: asset.mimeType, id: asset.id, url: asset.url }],
				...(asset.mimeType.startsWith("image/")
					? { attachments: [{ assetId: asset.id, alt: asset.filename }] }
					: {}),
			}
		},
	},
]
