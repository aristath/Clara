import { readFile, stat } from "node:fs/promises"
import { getAsset, readImageDimensions, reuseOrSaveImage, saveAssetBuffer, sniffMime } from "../chat/assets"
import { DEFAULT_IMAGE_GUIDANCE } from "../integrations/image-config"
import { generateQwenImage, ImageOutcomeUnknownError } from "../integrations/imagegen"
import { llmString } from "../llm/strings"
import {
	optionalFiniteNumberArg,
	optionalBooleanArg,
	optionalStringArg,
	requiredStringArg,
	stringArgOr,
	type BuiltinTool,
	type ToolContext,
	type ToolResult,
} from "./types"

const MAX_IMAGE_REFERENCES = 10
const generationProperties = {
	reference_paths: {
		type: "array",
		items: { type: "string", minLength: 1 },
		maxItems: MAX_IMAGE_REFERENCES,
		description: "",
	},
	transparent_background: { type: "boolean", description: "" },
	width: { type: "integer", description: "" },
	height: { type: "integer", description: "" },
	steps: { type: "integer", description: "" },
	guidance: { type: "number", description: "" },
	seed: { type: "integer", description: "" },
	negative_prompt: { type: "string", description: "" },
	sampler: { type: "string", description: "" },
	scheduler: { type: "string", description: "" },
	filename: { type: "string", description: "" },
	alt: { type: "string", description: "" },
}

function boundedNumber(
	value: unknown,
	field: string,
	fallback: number,
	min: number,
	max: number,
	integer = true,
): number {
	const number = optionalFiniteNumberArg(value, field) ?? fallback
	if (number < min || number > max || (integer && !Number.isInteger(number)))
		throw new Error(`${field} must be ${integer ? "an integer" : "a number"} from ${min} to ${max}`)
	return number
}

async function createImage(
	args: Record<string, unknown>,
	ctx: ToolContext | undefined,
	edit: boolean,
): Promise<ToolResult> {
	ctx?.signal?.throwIfAborted()
	const prompt = requiredStringArg(edit ? args.instruction : args.prompt, edit ? "instruction" : "prompt")
	if (args.strength !== undefined)
		throw new Error(
			"Qwen reference editing has no img2img strength parameter. Describe how much to change in instruction.",
		)
	const supplied = args.reference_paths === undefined ? [] : args.reference_paths
	if (!Array.isArray(supplied) || supplied.some((path) => typeof path !== "string" || !path.trim()))
		throw new Error("reference_paths must be an ordered list of image paths")
	const paths = [...(supplied as string[])]
	const inputPath = optionalStringArg(args.input_path, "input_path")
	if (inputPath !== undefined) paths.unshift(requiredStringArg(inputPath, "input_path"))
	if (paths.length > MAX_IMAGE_REFERENCES)
		throw new Error(`Qwen-Image-2.1 supports at most ${MAX_IMAGE_REFERENCES} references`)
	if (edit && !paths.length) throw new Error("edit_image requires input_path or reference_paths")
	const references: Buffer[] = []
	let defaults = { width: 1024, height: 1024 }
	for (const path of paths) {
		const info = await stat(path)
		if (!info.isFile() || info.size > 32 * 1024 * 1024)
			throw new Error("Reference must be an image file at most 32 MiB")
		const reference = await readFile(path)
		const mime = sniffMime(reference)
		if (!mime || !["image/png", "image/jpeg", "image/webp"].includes(mime))
			throw new Error("Reference image must be PNG, JPEG, or WebP")
		const dims = readImageDimensions(reference, mime)
		if (!dims.width || !dims.height) throw new Error("Cannot read reference image dimensions")
		if (edit && !references.length) {
			const scale = Math.min(1, 1024 / Math.max(dims.width, dims.height))
			const round = (v: number) => Math.max(64, Math.round((v * scale) / 32) * 32)
			defaults = { width: round(dims.width), height: round(dims.height) }
		}
		references.push(reference)
	}
	const width = boundedNumber(args.width, "width", defaults.width, 64, 4096)
	const height = boundedNumber(args.height, "height", defaults.height, 64, 4096)
	if (width % 32 || height % 32) throw new Error("Dimensions must be multiples of 32")
	const steps = boundedNumber(args.steps, "steps", 25, 1, 2147483647)
	const guidance = boundedNumber(args.guidance, "guidance", DEFAULT_IMAGE_GUIDANCE, 0, Number.MAX_VALUE, false)
	const seed = boundedNumber(args.seed, "seed", -1, -1, Number.MAX_SAFE_INTEGER)
	const negativePrompt = optionalStringArg(args.negative_prompt, "negative_prompt")
	const filename = stringArgOr(args.filename, "filename", edit ? "edited.png" : "generated.png")
	const alt = stringArgOr(args.alt, "alt", filename)
	let result: Awaited<ReturnType<typeof generateQwenImage>>
	try {
		result = await generateQwenImage(
			{
				prompt,
				negativePrompt,
				width,
				height,
				steps,
				guidance,
				seed,
				references,
				transparentBackground: optionalBooleanArg(args.transparent_background, "transparent_background"),
				sampler: optionalStringArg(args.sampler, "sampler"),
				scheduler: optionalStringArg(args.scheduler, "scheduler"),
			},
			{ signal: ctx?.signal },
		)
	} catch (error) {
		if (error instanceof ImageOutcomeUnknownError)
			return { ok: false, text: error.message, data: { outcomeUnknown: true, image_job_id: error.jobId } }
		throw error
	}
	let asset: Awaited<ReturnType<typeof saveAssetBuffer>>
	try {
		asset = await saveAssetBuffer(result.buffer, {
			filename,
			mimeType: "image/png",
			source: "tool",
			provenance: {
				tool: edit ? "edit_image" : "generate_image",
				prompt: result.prompt ?? prompt,
				job_id: ctx?.parentJobId ?? null,
				backend_job_id: result.jobId,
				session_id: ctx?.sessionId ?? null,
				parameters: {
					...args,
					width,
					height,
					steps,
					guidance,
					seed,
					...(result.model ? { model: result.model } : {}),
					...(result.backend ? { backend: result.backend } : {}),
					sampler: args.sampler ?? "euler",
					scheduler: args.scheduler ?? "simple",
				},
			},
		})
	} catch (error) {
		return {
			ok: false,
			text: `Image job ${result.jobId} completed, but Clara could not store its image. Inspect this backend job; do not generate a duplicate automatically. ${error instanceof Error ? error.message : String(error)}`,
			data: { outcomeUnknown: true, image_job_id: result.jobId, backend_status: "completed" },
		}
	}
	return {
		ok: true,
		text: llmString(edit ? "tool_results.image.edited" : "tool_results.image.generated", {
			alt,
			url: asset.url,
			asset_id: asset.id,
			warnings: "",
			job_id: result.jobId,
		}),
		attachments: [{ assetId: asset.id, alt }],
		data: { asset_id: asset.id, url: asset.url, image_job_id: result.jobId },
	}
}

export const imageTools: BuiltinTool[] = [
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
	{
		name: "generate_image",
		definition: {
			type: "function",
			function: {
				name: "generate_image",
				description: "",
				parameters: {
					type: "object",
					properties: { prompt: { type: "string", description: "" }, ...generationProperties },
					required: ["prompt"],
					additionalProperties: false,
				},
			},
		},
		execute: (args, ctx) => createImage(args, ctx, false),
	},
	{
		name: "edit_image",
		definition: {
			type: "function",
			function: {
				name: "edit_image",
				description: "",
				parameters: {
					type: "object",
					properties: {
						input_path: { type: "string", description: "" },
						instruction: { type: "string", description: "" },
						...generationProperties,
					},
					required: ["instruction"],
					anyOf: [{ required: ["input_path"] }, { required: ["reference_paths"] }],
					additionalProperties: false,
				},
			},
		},
		execute: (args, ctx) => createImage(args, ctx, true),
	},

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
