import { invocationFingerprint } from "./jobs/invocation"
import { displayGeneratedMedia } from "../display/generated-media"
import { readFile, stat } from "node:fs/promises"
import { isAbsolute } from "node:path"
import { expandPath } from "../core/workspace"
import {
	getAsset,
	inheritedMediaNsfw,
	getAssetLocalPath,
	readImageDimensions,
	reuseOrSaveImage,
	saveAssetBuffer,
	sniffMime,
} from "../chat/assets"
import { IMAGE_MODELS, type ImageModelId } from "../integrations/image-config"
import { readImageRecipe } from "../integrations/image-recipes"
import { generateImage, ImageOutcomeUnknownError } from "../integrations/imagegen"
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
	nsfw: { type: "boolean", description: "" },
	explicit: { type: "boolean", description: "" },
	model: { type: "string", enum: Object.keys(IMAGE_MODELS), description: "" },
	style: { type: "string", description: "" },
	style_strength: { type: "number", description: "", minimum: 0, maximum: 2 },
	reid_strength: { type: "number", description: "", minimum: 0, maximum: 2 },
	reference_image: { type: "string", description: "" },
	identities: {
		type: "array",
		description: "",
		items: {
			type: "object",
			required: ["subject", "description"],
			additionalProperties: false,
			properties: {
				subject: { type: "string" },
				description: { type: "string" },
				recipe_sha256: { type: "string" },
			},
		},
	},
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
	const scene = requiredStringArg(edit ? args.instruction : args.prompt, edit ? "instruction" : "prompt")
	const { recipe, styles, recipeSha256 } = readImageRecipe()
	const modelId = optionalStringArg(args.model, "model") ?? recipe.default_model
	if (!Object.hasOwn(IMAGE_MODELS, modelId)) throw new Error(`Unknown image model: ${modelId}`)
	const model = IMAGE_MODELS[modelId as ImageModelId]
	const modelDefaults = recipe.models[modelId as ImageModelId]
	if (!modelDefaults) throw new Error(`Image recipe has no defaults for ${modelId}`)
	const isKrea = modelId !== "qwen-image-2.1"
	const explicit = optionalBooleanArg(args.explicit, "explicit") ?? recipe.explicit ?? false
	if (explicit && !isKrea) throw new Error("Explicit anatomy adapters require a Krea model")
	if (!isKrea && args.reid_strength !== undefined) throw new Error("ReID is supported only by Krea")
	const styleId = optionalStringArg(args.style, "style") ?? (isKrea ? recipe.default_style : null)
	const style = styleId && styleId !== "none" ? styles.find((value) => value.id === styleId) : undefined
	if (styleId && styleId !== "none" && !style) throw new Error(`Unknown Krea style: ${styleId}`)
	if (style && !isKrea) throw new Error("Style LoRAs are supported only by Krea; use style: none with Qwen")
	const styleStrength = boundedNumber(
		args.style_strength,
		"style_strength",
		style?.default_strength ?? recipe.style_strength,
		0,
		2,
		false,
	)
	const reidStrength = boundedNumber(args.reid_strength, "reid_strength", recipe.reid_strength, 0, 2, false)
	const rawIdentities = args.identities ?? []
	if (!Array.isArray(rawIdentities)) throw new Error("identities must be an array from visual-identity")
	const identities = rawIdentities.map((value: unknown) => {
		if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid text identity")
		const entry = value as Record<string, unknown>
		const subject = requiredStringArg(entry.subject, "identity.subject")
		const description = requiredStringArg(entry.description, "identity.description")
		const hash = optionalStringArg(entry.recipe_sha256, "identity.recipe_sha256")
		if (hash !== undefined && !/^[a-f0-9]{64}$/.test(hash)) throw new Error("Invalid identity recipe hash")
		return { subject, description, ...(hash === undefined ? {} : { recipe_sha256: hash }) }
	})
	let prompt = [...identities.map((identity) => identity.description), scene].join("\n\n")
	if (style && styleStrength > 0 && !prompt.trimEnd().endsWith(style.trigger)) prompt += `\n\n${style.trigger}`
	const transparent = optionalBooleanArg(args.transparent_background, "transparent_background")
	if (isKrea && transparent === true)
		throw new Error("Krea does not support native transparent output; select qwen-image-2.1")
	if (args.strength !== undefined)
		throw new Error(
			"Reference editing has no img2img strength parameter. Describe how much to change in instruction.",
		)
	const supplied = args.reference_paths === undefined ? [] : args.reference_paths
	if (!Array.isArray(supplied) || supplied.some((path) => typeof path !== "string" || !path.trim()))
		throw new Error("reference_paths must be an ordered list of image paths")
	const paths = [...(supplied as string[])]
	const referenceImage = optionalStringArg(args.reference_image, "reference_image")
	if (referenceImage) {
		const expanded = expandPath(referenceImage)
		paths.unshift(isAbsolute(expanded) ? expanded : getAssetLocalPath(referenceImage))
	}
	const inputPath = optionalStringArg(args.input_path, "input_path")
	if (inputPath !== undefined) paths.unshift(requiredStringArg(inputPath, "input_path"))
	if (paths.length > model.references)
		throw new Error(`${modelId} supports at most ${model.references} reference images`)
	if (edit && !paths.length) throw new Error("edit_image requires input_path or reference_paths")
	const nsfw = inheritedMediaNsfw(args.nsfw, [referenceImage ?? "", ...paths.map((path) => expandPath(path))])
	const references: Buffer[] = []
	let defaults = { width: modelDefaults.width, height: modelDefaults.height }
	for (const suppliedPath of paths) {
		const path = expandPath(suppliedPath)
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
	const steps = boundedNumber(args.steps, "steps", modelDefaults.steps, 1, 2147483647)
	const guidance = boundedNumber(args.guidance, "guidance", modelDefaults.guidance, 0, Number.MAX_VALUE, false)
	const seed = boundedNumber(args.seed, "seed", modelDefaults.seed, -1, Number.MAX_SAFE_INTEGER)
	const negativePrompt = optionalStringArg(args.negative_prompt, "negative_prompt")
	const filename = stringArgOr(args.filename, "filename", edit ? "edited.png" : "generated.png")
	const alt = stringArgOr(args.alt, "alt", filename)
	let result: Awaited<ReturnType<typeof generateImage>>
	try {
		result = await generateImage(
			{
				prompt,
				model: model.name,
				explicit,
				...(style && styleStrength > 0
					? { style: { id: style.id, filename: style.filename, strength: styleStrength } }
					: {}),
				...(isKrea && references.length ? { reidStrength } : {}),
				negativePrompt,
				width,
				height,
				steps,
				guidance,
				seed,
				references,
				transparentBackground: transparent,
				sampler: optionalStringArg(args.sampler, "sampler") ?? modelDefaults.sampler,
				scheduler: optionalStringArg(args.scheduler, "scheduler") ?? modelDefaults.scheduler,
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
			nsfw,
			source: "tool",
			provenance: {
				tool: edit ? "edit_image" : "generate_image",
				...(ctx?.invocationId
					? { invocation_id: ctx.invocationId, request_sha256: invocationFingerprint(args) }
					: {}),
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
					seed: result.seed ?? seed,
					...(result.model ? { model: result.model } : {}),
					...(result.backend ? { backend: result.backend } : {}),
					model_id: modelId,
					explicit,
					identities,
					image_recipe: recipe,
					image_recipe_sha256: recipeSha256,
					style: style ? { ...style, strength: styleStrength } : null,
					reid:
						isKrea && references.length > 0
							? { filename: "krea2_reid_rank32.safetensors", strength: reidStrength }
							: null,
					sampler: args.sampler ?? modelDefaults.sampler,
					scheduler: args.scheduler ?? modelDefaults.scheduler,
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
	const display = await displayGeneratedMedia(asset.id, ctx?.signal)
	return {
		ok: true,
		text: llmString(edit ? "tool_results.image.edited" : "tool_results.image.generated", {
			alt,
			url: asset.url,
			asset_id: asset.id,
			warnings: display.ok ? "" : llmString("tool_results.media.display_failed", { error: display.error }),
			job_id: result.jobId,
		}),
		attachments: [{ assetId: asset.id, alt }],
		data: { asset_id: asset.id, url: asset.url, image_job_id: result.jobId, nsfw, display },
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
					anyOf: [
						{ required: ["input_path"] },
						{ required: ["reference_paths"] },
						{ required: ["reference_image"] },
					],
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
