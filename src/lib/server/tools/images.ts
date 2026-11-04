import { readFile, stat } from "node:fs/promises"
import { getAsset, reuseOrSaveImage, sniffMime } from "../chat/assets"
import { imageToolDefinition } from "../playbooks/image-tool-definition"
import { imageCatalog } from "../integrations/image-recipes"
import { llmString } from "../llm/strings"
import { optionalStringArg, stringArgOr, type BuiltinTool } from "./types"

export const imageTools: BuiltinTool[] = [
	{
		name: "image_catalog",
		definition: {
			type: "function",
			function: {
				name: "image_catalog",
				description: "",
				parameters: {
					type: "object",
					properties: {
						kind: { type: "string", enum: ["content", "style"], description: "" },
						tags: { type: "array", items: { type: "string" }, description: "" },
						model: { type: "string", description: "" },
					},
				},
			},
		},
		execute: (args, ctx) => imageCatalog(args, ctx?.maxResultBytes ? ctx.maxResultBytes - 512 : undefined),
	},
	{
		name: "view_image",
		definition: {
			type: "function",
			function: {
				name: "view_image",
				description: "",
				parameters: {
					type: "object",
					additionalProperties: false,
					properties: {
						path: { type: "string", description: "" },
						asset_id: { type: "string", description: "" },
					},
					oneOf: [{ required: ["path"] }, { required: ["asset_id"] }],
				},
			},
		},
		execute: async (args, ctx) => {
			ctx?.signal?.throwIfAborted()
			const path = optionalStringArg(args.path, "path")
			const assetId = optionalStringArg(args.asset_id, "asset_id")
			if (Boolean(path) === Boolean(assetId))
				throw new Error("view_image requires exactly one of path or asset_id")
			let asset = assetId ? getAsset(assetId) : null
			if (assetId && !asset) throw new Error("Image asset not found")
			if (path) {
				const info = await stat(path)
				if (!info.isFile() || info.size > 32 * 1024 * 1024)
					throw new Error("Image must be a file at most 32 MiB")
				const buffer = await readFile(path)
				const mimeType = sniffMime(buffer)
				if (!mimeType || !["image/png", "image/jpeg", "image/webp"].includes(mimeType))
					throw new Error("view_image supports PNG, JPEG, and WebP")
				asset = await reuseOrSaveImage(
					buffer,
					{
						filename: path.split("/").pop() ?? "image",
						mimeType,
						source: "tool",
						provenance: { tool: "view_image", session_id: ctx?.sessionId ?? null, parameters: { path } },
					},
					path,
				)
			}
			if (!asset || !["image/png", "image/jpeg", "image/webp"].includes(asset.mimeType))
				throw new Error("view_image supports PNG, JPEG, and WebP")
			return {
				ok: true,
				text: `Image pixels loaded for visual inspection: ${asset.filename} (asset_id: ${asset.id}).`,
				attachments: [{ assetId: asset.id, alt: asset.filename }],
			}
		},
	},
	...(["generate_image", "edit_image"] as const).map((name): BuiltinTool => ({
		name,
		get definition() {
			return imageToolDefinition(name)
		},
		execute: async (args, ctx) =>
			(await import("./playbooks")).executeToolPlaybook(
				"generate-clara-image",
				{ ...args, operation: name === "edit_image" ? "edit" : "generate" },
				ctx,
			),
	})),

	{
		name: "attach_image",
		definition: {
			type: "function",
			function: {
				name: "attach_image",
				description: "",
				parameters: {
					type: "object",
					properties: {
						path: { type: "string", description: "" },
						data_url: { type: "string", description: "" },
						filename: { type: "string", description: "" },
						alt: { type: "string", description: "" },
					},
				},
			},
		},
		execute: async ({ path, data_url, filename, alt }, ctx) => {
			const sourcePath = optionalStringArg(path, "path")
			const sourceDataUrl = optionalStringArg(data_url, "data_url")
			const pathName = sourcePath?.split("/").pop()
			let fallbackName = "image"
			if (pathName) fallbackName = pathName
			const sourceName = stringArgOr(filename, "filename", fallbackName)
			let buffer: Buffer
			let mimeType = mimeFromFilename(sourceName) ?? "image/png"
			if (sourceDataUrl?.trim()) {
				const parsed = parseDataUrl(sourceDataUrl)
				buffer = parsed.buffer
				mimeType = parsed.mimeType
			} else if (sourcePath) {
				buffer = await readFile(sourcePath)
				mimeType = mimeFromFilename(sourcePath) ?? mimeType
			} else {
				throw new Error(llmString("tool_errors.image.attach_source_required"))
			}

			const asset = await reuseOrSaveImage(
				buffer,
				{
					filename: sourceName,
					mimeType,
					source: "tool",
					provenance: {
						tool: "attach_image",
						job_id: ctx?.parentJobId ?? null,
						session_id: ctx?.sessionId ?? null,
						parameters: { path: sourcePath ?? null },
					},
				},
				sourceDataUrl?.trim() ? undefined : sourcePath,
			)
			const label = stringArgOr(alt, "alt", asset.filename)
			return {
				ok: true,
				text: llmString("tool_results.image.attached", {
					alt: label,
					url: asset.url,
					asset_id: asset.id,
				}),
				attachments: [
					{ assetId: asset.id, alt: label, ...(filename === undefined ? {} : { filename: sourceName }) },
				],
			}
		},
	},
]

function parseDataUrl(value: string): { mimeType: string; buffer: Buffer } {
	const match = /^data:([^;,]+);base64,(.+)$/s.exec(value)
	if (!match) throw new Error(llmString("tool_errors.image.data_url_base64"))
	return {
		mimeType: match[1],
		buffer: Buffer.from(match[2], "base64"),
	}
}

function mimeFromFilename(filename: string): string | null {
	const lower = filename.toLowerCase()
	if (lower.endsWith(".jpg") || lower.endsWith(".jpeg")) return "image/jpeg"
	if (lower.endsWith(".png")) return "image/png"
	if (lower.endsWith(".gif")) return "image/gif"
	if (lower.endsWith(".webp")) return "image/webp"
	if (lower.endsWith(".svg")) return "image/svg+xml"
	return null
}
