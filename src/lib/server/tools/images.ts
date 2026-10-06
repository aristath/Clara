import { readFile, stat } from "node:fs/promises"
import { readImageDimensions, saveAssetBuffer, sniffMime } from "../chat/assets"
import { generateQwenImage } from "../integrations/imagegen"
import { llmString } from "../llm/strings"
import {
	optionalFiniteNumberArg,
	optionalStringArg,
	requiredStringArg,
	stringArgOr,
	type BuiltinTool,
	type ToolContext,
	type ToolResult,
} from "./types"

const generationProperties = {
	width: { type: "integer", description: "" },
	height: { type: "integer", description: "" },
	steps: { type: "integer", description: "" },
	guidance: { type: "number", description: "" },
	seed: { type: "integer", description: "" },
	negative_prompt: { type: "string", description: "" },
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
	let reference: Buffer | undefined
	let defaults = { width: 1024, height: 1024 }
	if (edit) {
		const path = requiredStringArg(args.input_path, "input_path")
		if ((await stat(path)).size > 20 * 1024 * 1024) throw new Error("Reference image must be at most 20 MiB")
		reference = await readFile(path)
		const mime = sniffMime(reference)
		if (!mime || !["image/png", "image/jpeg", "image/webp"].includes(mime))
			throw new Error("Reference image must be PNG, JPEG, or WebP")
		const dims = readImageDimensions(reference, mime)
		if (!dims.width || !dims.height) throw new Error("Cannot read reference image dimensions")
		const scale = Math.min(1, 1024 / Math.max(dims.width, dims.height))
		const round = (v: number) => Math.max(256, Math.round((v * scale) / 32) * 32)
		defaults = { width: round(dims.width), height: round(dims.height) }
	}
	const width = boundedNumber(args.width, "width", defaults.width, 256, 1536)
	const height = boundedNumber(args.height, "height", defaults.height, 256, 1536)
	if (width % 32 || height % 32 || width * height > 1024 * 1024)
		throw new Error("Dimensions must be multiples of 32 with at most 1048576 pixels total")
	const steps = boundedNumber(args.steps, "steps", 25, 1, 50)
	const guidance = boundedNumber(args.guidance, "guidance", 3, 0, 10, false)
	const seed = boundedNumber(args.seed, "seed", -1, -1, 2147483647)
	const negativePrompt = optionalStringArg(args.negative_prompt, "negative_prompt")
	const filename = stringArgOr(args.filename, "filename", edit ? "edited.png" : "generated.png")
	const alt = stringArgOr(args.alt, "alt", filename)
	const result = await generateQwenImage(
		{ prompt, negativePrompt, width, height, steps, guidance, seed, reference },
		{ signal: ctx?.signal },
	)
	let asset: Awaited<ReturnType<typeof saveAssetBuffer>>
	try {
		asset = await saveAssetBuffer(result.buffer, { filename, mimeType: "image/png", source: "tool" })
	} catch (error) {
		throw new Error(
			`Image job ${result.jobId} completed, but Clara could not store its image. Do not generate a duplicate automatically.`,
			{ cause: error },
		)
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
	}
}

export const imageTools: BuiltinTool[] = [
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
					required: ["input_path", "instruction"],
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
		execute: async ({ path, data_url, filename, alt }) => {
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

			const asset = await saveAssetBuffer(buffer, { filename: sourceName, mimeType, source: "tool" })
			const label = stringArgOr(alt, "alt", asset.filename)
			return {
				ok: true,
				text: llmString("tool_results.image.attached", {
					alt: label,
					url: asset.url,
					asset_id: asset.id,
				}),
				attachments: [{ assetId: asset.id, alt: label }],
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
