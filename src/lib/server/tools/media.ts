import { basename } from "node:path"
import { getAsset, getAssetLocalPath, saveAssetFile, validAssetFilename } from "../chat/assets"
import { updateMedia } from "../chat/media-library"
import { extractVideoFrame, stitchVideos, type VideoFrame } from "../chat/video-frames"
import { mimeTypeFor } from "../files/workspace"
import { builtinToolDefinition } from "./native-registry.ts"
import { optionalBooleanArg, optionalStringArg, requiredStringArg, type BuiltinTool } from "./types"
import { executeDomainTool } from "../core/domain-tools"
import { domainObservations } from "../core/domain-client"
import { mediaScope } from "../chat/media-catalog"
import { breathingPresetDir } from "../integrations/breathing-presets"

function nativeMediaTool(name: string): BuiltinTool {
	return {
		name,
		get definition() {
			return builtinToolDefinition(name)
		},
		async execute(args, ctx) {
			ctx?.signal?.throwIfAborted()
			return await executeDomainTool(name, args, ctx, {
				scope: mediaScope(),
				media: domainObservations().media,
				context: { breathingDirectory: breathingPresetDir() },
			})
		},
	}
}

export const mediaTools: BuiltinTool[] = [
	nativeMediaTool("view_video"),
	{
		name: "media_stitch_videos",
		get definition() {
			return builtinToolDefinition("media_stitch_videos")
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
				data: { ...result, url: asset.url, path: getAssetLocalPath(asset.id) },
				attachments: [{ assetId: asset.id, alt: filename }],
			}
		},
	},
	{
		name: "media_extract_frames",
		get definition() {
			return builtinToolDefinition("media_extract_frames")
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
	nativeMediaTool("media_list"),
	nativeMediaTool("get_available_assets_tags"),
	nativeMediaTool("media_get"),
	{
		name: "media_update",
		get definition() {
			return builtinToolDefinition("media_update")
		},
		execute: async (args, ctx) => {
			ctx?.signal?.throwIfAborted()
			const id = requiredStringArg(args.id, "id")
			const metadata = {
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
					description: asset.description ?? "",
					people: asset.people ?? [],
					tags: asset.tags ?? [],
				},
			}
		},
	},
	{
		name: "save_media",
		get definition() {
			return builtinToolDefinition("save_media")
		},
		execute: async ({ path, filename }, ctx) => {
			const source = requiredStringArg(path, "path")
			const name = validAssetFilename(filename === undefined ? basename(source) : filename)
			const asset = await saveAssetFile(source, name, await mimeTypeFor(source), {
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
