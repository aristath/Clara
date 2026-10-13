import { basename } from "node:path"
import { saveAssetFile, validAssetFilename } from "../chat/assets"
import { mimeTypeFor } from "../files/workspace"
import { getMedia, getMediaDetails, listMedia, updateMedia } from "../chat/media-library"
import type { MediaLibraryOptions } from "@clara/shared"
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

export const mediaTools: BuiltinTool[] = [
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
						search: { type: "string", description: "" },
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
			const limit = pagination(args.limit, "limit", 48, 100)
			const offset = pagination(args.offset, "offset", 0, Number.MAX_SAFE_INTEGER)
			const page = await listMedia({
				search: optionalStringArg(args.search, "search"),
				kind: kind as MediaLibraryOptions["kind"],
				source: source as MediaLibraryOptions["source"],
				limit,
				offset,
			})
			return {
				ok: true,
				text: `Found ${page.total} media items; returned ${page.items.length}. Use media_get with an item ID for its path and generation details.`,
				data: {
					items: page.items.map(({ id, filename }) => ({ id, filename })),
					total: page.total,
					next_offset: offset + page.items.length < page.total ? offset + page.items.length : null,
				},
			}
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
					},
					required: ["id"],
				},
			},
		},
		execute: async (args, ctx) => {
			ctx?.signal?.throwIfAborted()
			const id = requiredStringArg(args.id, "id")
			const includeGeneration = optionalBooleanArg(args.include_generation, "include_generation") ?? false
			const media = await getMedia(id)
			if (!media) return { ok: false, text: `Media '${id}' not found.`, data: { id } }
			const generation = includeGeneration ? await getMediaDetails(id) : null
			const { asset, path } = media
			return {
				ok: true,
				text: `Media details for ${asset.filename}.`,
				data: {
					id: asset.id,
					filename: asset.filename,
					description: asset.description ?? "",
					people: asset.people ?? [],
					tags: asset.tags ?? [],
					path,
					url: asset.url,
					...(asset.width == null ? {} : { width: asset.width }),
					...(asset.height == null ? {} : { height: asset.height }),
					...(generation
						? {
								datetime: generation.datetime,
								tool: generation.tool,
								prompt: generation.prompt,
								job_id: generation.job_id,
								session_id: generation.session_id,
								generation_parameters: generation.generation_parameters,
							}
						: {}),
				},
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
