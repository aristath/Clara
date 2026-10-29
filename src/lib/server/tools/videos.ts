import { mediaCatalog, visibleMediaRecord, visibleMediaRecords } from "../chat/media-catalog"
import { invocationFingerprint } from "./jobs/invocation"
import { displayGeneratedMedia } from "../display/generated-media"
import { createHash, randomInt, randomUUID } from "node:crypto"
import { readFile, stat } from "node:fs/promises"
import { dirname, isAbsolute, join } from "node:path"
import { expandPath } from "../core/workspace"
import { readFolderPlaybookFile } from "../playbooks/folder-files"
import {
	readVideoRecipe,
	VIDEO_MODELS,
	WAN_NUMBERS,
	WAN_STRINGS,
	type VideoModelId,
} from "../integrations/video-config"
import {
	getAsset,
	getAssetLocalPath,
	readImageDimensions,
	saveAssetFile,
	inheritedMediaNsfw,
	sniffMime,
	type MediaProvenance,
} from "../chat/assets"
import {
	submitVideo,
	videoJobStatus,
	waitForVideo,
	type VideoJob,
	type VideoRequest,
	MAX_VIDEO_REQUEST_BYTES,
} from "../integrations/videogen"
import { llmString } from "../llm/strings"
import {
	optionalFiniteNumberArg,
	optionalBooleanArg,
	optionalStringArg,
	requiredStringArg,
	type BuiltinTool,
	type ToolContext,
	type ToolResult,
} from "./types"

function number(value: unknown, name: string, fallback: number, min: number, max: number, integer = true): number {
	const result = optionalFiniteNumberArg(value, name) ?? fallback
	if (!Number.isFinite(result) || result < min || result > max || (integer && !Number.isInteger(result)))
		throw new Error(`${name} must be ${integer ? "an integer" : "a number"} from ${min} to ${max}`)
	return result
}
async function reference(
	path: string,
	kind: "image" | "video" | "audio" = "image",
	mimeHint?: string,
): Promise<{ bytes: Buffer; mime: string }> {
	const info = await stat(path)
	if (!info.isFile() || info.size > MAX_VIDEO_REQUEST_BYTES)
		throw new Error("Reference must be a file within the backend transport limit")
	const bytes = await readFile(path)
	const mediaMimes: Record<string, string> = {
		mp4: "video/mp4",
		webm: "video/webm",
		mov: "video/quicktime",
		mkv: "video/x-matroska",
		wav: "audio/wav",
		mp3: "audio/mpeg",
		flac: "audio/flac",
		ogg: "audio/ogg",
		m4a: "audio/mp4",
	}
	if (kind !== "image") {
		const mime = mimeHint ?? mediaMimes[path.split(".").pop()?.toLowerCase() ?? ""]
		if (!mime?.startsWith(`${kind}/`)) throw new Error(`Unsupported reference ${kind} format`)
		return { bytes, mime }
	}
	const mime = sniffMime(bytes)
	if (!mime || !["image/png", "image/jpeg", "image/webp"].includes(mime))
		throw new Error("Reference must be PNG, JPEG or WebP")
	const dims = readImageDimensions(bytes, mime)
	if (!dims.width || !dims.height) throw new Error("Cannot read reference image dimensions")
	return { bytes, mime }
}

async function videoProvenance(job: VideoJob, origin?: MediaProvenance): Promise<MediaProvenance> {
	// The backend already saves these alongside video.mp4, without reference bytes.
	const folder = dirname(job.result!.video_path)
	const optionalText = async (name: string): Promise<string | null> => {
		try {
			const path = join(folder, name)
			const info = await stat(path)
			if (!info.isFile() || info.size > 256 * 1024) return null
			return await readFile(path, "utf8")
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") return null
			throw error
		}
	}
	const prompt = await optionalText("prompt.txt")
	const settings = await optionalText("settings.json")
	let parameters = origin?.parameters ?? null
	if (settings) {
		try {
			const parsed: unknown = JSON.parse(settings)
			if (parsed && typeof parsed === "object" && !Array.isArray(parsed))
				parameters = { ...parameters, ...(parsed as Record<string, unknown>) }
		} catch {
			/* Older backend outputs can have incomplete sidecar metadata. */
		}
	}
	return {
		...origin,
		tool: origin?.tool ?? "generate_video",
		prompt: prompt === null ? (origin?.prompt ?? null) : prompt.replace(/\n$/, ""),
		backend_job_id: job.id,
		parameters,
	}
}

export async function completeVideo(
	job: VideoJob,
	origin?: MediaProvenance,
	signal?: AbortSignal,
): Promise<ToolResult | null> {
	if (["queued", "running"].includes(job.status)) return null
	if (job.status !== "succeeded")
		return {
			ok: false,
			text: llmString("tool_results.video.failed", {
				id: job.id,
				status: job.status,
				error: job.error ?? "No details",
			}),
			data: {
				video_job_id: job.id,
				cancelled: job.status === "cancelled",
				outcomeUnknown: job.status === "unknown",
			},
		}
	const result = job.result
	if (
		!result ||
		typeof result.video_path !== "string" ||
		!isAbsolute(result.video_path) ||
		!result.video_path.endsWith("/video.mp4")
	)
		throw new Error(`Video job ${job.id} completed with invalid output metadata; do not generate a duplicate`)
	try {
		const provenance = await videoProvenance(job, origin)
		const args = provenance.parameters ?? {}
		const nsfw = inheritedMediaNsfw(
			args.nsfw,
			[
				args.start_frame,
				args.end_frame,
				...(Array.isArray(args.reference_images) ? (args.reference_images as unknown[]) : []),
				...(Array.isArray(args.reference_videos) ? (args.reference_videos as unknown[]) : []),
			]
				.filter((value): value is string => typeof value === "string")
				.flatMap((value) => [value, expandPath(value)]),
		)
		const asset = await saveAssetFile(result.video_path, "video.mp4", "video/mp4", provenance, nsfw)
		const thumbnail = await saveAssetFile(result.thumbnail_path, "video-preview.png", "image/png", provenance, nsfw)
		mediaCatalog().update(asset.id, { ownedAssetIds: [thumbnail.id] })
		const display = await displayGeneratedMedia(asset.id, signal)
		return {
			ok: true,
			text:
				llmString("tool_results.video.generated", { id: job.id, url: asset.url }) +
				(display.ok ? "" : llmString("tool_results.media.display_failed", { error: display.error })),
			attachments: [{ assetId: asset.id, alt: "Generated video" }],
			data: {
				...result,
				video_job_id: job.id,
				asset_id: asset.id,
				nsfw,
				url: asset.url,
				thumbnail_asset_id: thumbnail.id,
				thumbnail_url: thumbnail.url,
				display,
			},
		}
	} catch (error) {
		throw new Error(
			`Video job ${job.id} completed, but Clara could not store its media. Do not generate a duplicate.`,
			{ cause: error },
		)
	}
}

function referencePaths(value: unknown, name: string): string[] {
	if (value === undefined) return []
	if (!Array.isArray(value) || value.some((path) => typeof path !== "string" || !path.trim()))
		throw new Error(`${name} must be an ordered list of local paths or owned asset IDs`)
	return value as string[]
}

/** Use the starting image's saved style, independently of today's image recipe. */
function startingFrameStyle(source: string) {
	const path = expandPath(source)
	const visible = isAbsolute(path)
		? visibleMediaRecords().find(({ record }) => getAssetLocalPath(record.id) === path)
		: visibleMediaRecord(source)
	const image = visible?.record
	if (!image?.mimeType.startsWith("image/")) return null
	const provenance = image.provenance
	if (!provenance || !["generate_image", "edit_image"].includes(provenance.tool)) return null
	const style = provenance.parameters?.style
	if (!style || typeof style !== "object" || Array.isArray(style)) return null
	const saved = style as Record<string, unknown>
	if (
		typeof saved.id !== "string" ||
		!saved.id.trim() ||
		saved.id === "none" ||
		typeof saved.trigger !== "string" ||
		!saved.trigger.trim() ||
		typeof saved.strength !== "number" ||
		!Number.isFinite(saved.strength) ||
		saved.strength <= 0
	)
		return null
	return { asset_id: image.id, id: saved.id, trigger: saved.trigger.trim(), strength: saved.strength }
}

async function generate(
	args: Record<string, unknown>,
	ctx: ToolContext | undefined,
	clara: boolean,
): Promise<ToolResult> {
	ctx?.signal?.throwIfAborted()
	const id = ctx?.parentJobId ?? randomUUID()
	const job = await videoJobStatus(id, ctx?.signal)
	if (!job) {
		for (const key of Object.keys(args))
			if (!(key in generationProperties)) throw new Error(`Unsupported video option: ${key}`)
		const { recipe, recipeSha256 } = readVideoRecipe()
		const model = optionalStringArg(args.model, "model") ?? recipe.default_model
		if (!Object.hasOwn(VIDEO_MODELS, model)) throw new Error(`Unknown video model: ${model}`)
		const defaults = recipe.models[model as VideoModelId]
		if (!defaults) throw new Error(`Video recipe has no defaults for ${model}`)
		const settings = { ...defaults, ...args }
		const isWan = model === "wan-remix"
		const hasVisualReference =
			args.start_frame !== undefined ||
			args.end_frame !== undefined ||
			[args.reference_images, args.reference_videos].some((value) => Array.isArray(value) && value.length > 0)
		let identities = args.identities ?? []
		if (clara && args.identities === undefined && !hasVisualReference) {
			const source = readFolderPlaybookFile("visual-identity", "recipe.json").content
			const identity = (
				JSON.parse(source) as { identities: { subject: string; description: string }[] }
			).identities.find((value) => value.subject.toLowerCase() === "clara")
			if (!identity) throw new Error("visual-identity has no Clara identity")
			identities = [
				{
					subject: identity.subject,
					description: identity.description,
					recipe_sha256: createHash("sha256").update(source).digest("hex"),
				},
			]
		}
		if (!Array.isArray(identities)) throw new Error("identities must be an array from visual-identity")
		const descriptions = identities.map((entry: unknown) => {
			if (!entry || typeof entry !== "object" || Array.isArray(entry)) throw new Error("Invalid text identity")
			const identity = entry as Record<string, unknown>
			requiredStringArg(identity.subject, "identity.subject")
			if (
				identity.recipe_sha256 !== undefined &&
				(typeof identity.recipe_sha256 !== "string" || !/^[a-f0-9]{64}$/.test(identity.recipe_sha256))
			)
				throw new Error("Invalid identity recipe hash")
			return requiredStringArg(identity.description, "identity.description")
		})
		optionalBooleanArg(args.nsfw, "nsfw")
		let prompt = [...descriptions, requiredStringArg(args.prompt, "prompt")].join("\n\n")
		const sourceStyle = isWan && typeof args.start_frame === "string" ? startingFrameStyle(args.start_frame) : null
		if (sourceStyle) {
			const scene = prompt
				.split("\n")
				.filter((line) => line.trim() !== sourceStyle.trigger)
				.join("\n")
				.trimEnd()
			prompt = `${scene}\n\n${sourceStyle.trigger}`
		}
		if (prompt.length > 16000) throw new Error("Combined prompt must be at most 16000 characters")
		const seed = number(settings.seed, "seed", -1, -1, Number.MAX_SAFE_INTEGER)
		const input: VideoRequest = {
			id,
			model: model as VideoModelId,
			prompt,
			width: number(settings.width, "width", NaN, isWan ? 16 : 32, 16384),
			height: number(settings.height, "height", NaN, isWan ? 16 : 32, 16384),
			duration_seconds: number(
				settings.duration_seconds,
				"duration_seconds",
				isWan ? 49 / 16 : NaN,
				isWan ? 0.001 : 1,
				isWan ? 10000 : 15,
				false,
			),
			steps: number(settings.steps, "steps", NaN, isWan ? 2 : 1, 10000),
			guidance: number(settings.guidance, "guidance", 1, 0, 100, false),
			seed: seed === -1 ? randomInt(2147483648) : seed,
			include_audio: optionalBooleanArg(settings.include_audio, "include_audio") ?? !isWan,
			provenance: {
				identities,
				video_recipe: recipe,
				video_recipe_sha256: recipeSha256,
				requested_seed: seed,
				...(sourceStyle ? { start_frame_style: sourceStyle } : {}),
			},
		}
		if (input.width % (isWan ? 16 : 32) || input.height % (isWan ? 16 : 32))
			throw new Error(`Dimensions must be multiples of ${isWan ? 16 : 32}`)
		const negative = optionalStringArg(settings.negative_prompt, "negative_prompt")
		if (negative !== undefined) input.negative_prompt = negative
		for (const name of ["sampler", "scheduler"] as const) {
			const value = optionalStringArg(settings[name], name)
			if (value !== undefined) input[name] = requiredStringArg(value, name)
		}
		if (isWan) {
			for (const key of [
				"reference_images",
				"reference_videos",
				"reference_audios",
				"include_reference_video_audio",
				"reference_image_size",
			])
				if (args[key] !== undefined)
					throw new Error(`${key} is MiniMax-only; WAN uses start_frame and end_frame`)
			if (input.include_audio) throw new Error("WAN Remix has no audio output; use include_audio=false")
			for (const [key, [min, max, integer]] of Object.entries(WAN_NUMBERS))
				if (settings[key] !== undefined) input[key] = number(settings[key], key, NaN, min, max, integer)
			for (const key of WAN_STRINGS)
				if (settings[key] !== undefined) input[key] = requiredStringArg(settings[key], key)
			input.tiled_vae = optionalBooleanArg(settings.tiled_vae, "tiled_vae") ?? true
			const fps = Number(input.fps ?? 16)
			// Explicit frames wins; explicit duration replaces recipe frame count.
			const frames =
				args.frames !== undefined
					? Number(input.frames)
					: args.duration_seconds !== undefined
						? Math.max(1, Math.round((input.duration_seconds * fps - 1) / 4) * 4 + 1)
						: Number(input.frames)
			if (!Number.isInteger(frames) || frames < 1 || frames > 16381 || frames % 4 !== 1)
				throw new Error("WAN frames must be 4k+1, from 1 to 16381")
			input.frames = frames
			input.fps = fps
			input.duration_seconds = frames / fps
			const split = Number(input.switch_step ?? Math.floor(input.steps / 2))
			if (!(split > 0 && split < input.steps)) throw new Error("switch_step must be between 1 and steps-1")
			input.switch_step = split
			if (
				Number(input.tile_overlap ?? 64) >= Number(input.tile_size ?? 256) ||
				Number(input.temporal_overlap ?? 8) >= Number(input.temporal_size ?? 32)
			)
				throw new Error("VAE overlap must be smaller than tile size")
		} else {
			for (const key of [...Object.keys(WAN_NUMBERS), ...WAN_STRINGS, "tiled_vae", "start_frame", "end_frame"])
				if (args[key] !== undefined) throw new Error(`${key} requires model=wan-remix`)
			if (Math.abs(input.duration_seconds * 24 - Math.round(input.duration_seconds * 24)) > 1e-6)
				throw new Error("Duration must represent a whole number of frames at 24 fps")
			input.include_reference_video_audio =
				optionalBooleanArg(settings.include_reference_video_audio, "include_reference_video_audio") ?? true
			const size = optionalStringArg(settings.reference_image_size, "reference_image_size") ?? "match"
			if (size !== "match" && size !== "max") throw new Error("reference_image_size must be match or max")
			input.reference_image_size = size
		}
		const images: Awaited<ReturnType<typeof reference>>[] = []
		const imagePaths = referencePaths(args.reference_images, "reference_images")
		const videoPaths = referencePaths(args.reference_videos, "reference_videos")
		const audioPaths = referencePaths(args.reference_audios, "reference_audios")
		if (
			imagePaths.length > 9 ||
			videoPaths.length > 3 ||
			audioPaths.length > 3 ||
			imagePaths.length + videoPaths.length + audioPaths.length > 12
		)
			throw new Error(
				"MiniMax H3 supports at most 9 images, 3 videos, 3 audio clips and 12 reference files total",
			)
		const load = async (path: string, kind: "image" | "video" | "audio") => {
			const expanded = expandPath(path)
			if (isAbsolute(expanded)) return reference(expanded, kind)
			const asset = getAsset(path)
			if (!asset?.mimeType.startsWith(`${kind}/`)) throw new Error(`Reference must be an owned ${kind} asset`)
			return reference(getAssetLocalPath(path), kind, asset.mimeType)
		}
		for (const path of imagePaths) images.push(await load(path, "image"))
		const encode = (image: Awaited<ReturnType<typeof reference>>) => ({
			mime: image.mime,
			base64: image.bytes.toString("base64"),
		})
		if (images.length === 1) input.reference = encode(images[0])
		else if (images.length) input.reference_images = images.map(encode)
		if (videoPaths.length)
			input.reference_videos = await Promise.all(
				videoPaths.map(async (path) => encode(await load(path, "video"))),
			)
		if (audioPaths.length)
			input.reference_audios = await Promise.all(
				audioPaths.map(async (path) => encode(await load(path, "audio"))),
			)
		if (isWan) {
			for (const key of ["start_frame", "end_frame"] as const) {
				if (args[key] !== undefined) input[key] = encode(await load(requiredStringArg(args[key], key), "image"))
			}
			if (!input.start_frame)
				throw new Error(
					"WAN requires start_frame; use the generate-clara-video playbook to create one with Krea",
				)
		}
		await submitVideo(input, ctx?.signal)
	}
	if (ctx?.parentJobId)
		return { ok: true, text: llmString("tool_results.video.pending", { id }), data: { video_job_id: id } }
	const completed = await waitForVideo(id, ctx?.signal)
	return (await completeVideo(
		completed,
		{
			tool: clara ? "generate_clara_animation" : "generate_video",
			...(ctx?.invocationId
				? { invocation_id: ctx.invocationId, request_sha256: invocationFingerprint(args) }
				: {}),
			prompt: typeof args.prompt === "string" ? args.prompt : null,
			job_id: ctx?.parentJobId ?? null,
			session_id: ctx?.sessionId ?? null,
			parameters: { ...args },
		},
		ctx?.signal,
	))!
}

const generationProperties = {
	nsfw: { type: "boolean", description: "" },
	model: { type: "string", enum: Object.keys(VIDEO_MODELS), description: "" },
	start_frame: { type: "string", description: "" },
	end_frame: { type: "string", description: "" },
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
	...Object.fromEntries(
		Object.entries(WAN_NUMBERS).map(([key, [minimum, maximum, integer]]) => [
			key,
			{ type: integer ? "integer" : "number", minimum, maximum, description: "" },
		]),
	),
	...Object.fromEntries(WAN_STRINGS.map((key) => [key, { type: "string", description: "" }])),
	tiled_vae: { type: "boolean", description: "" },
	prompt: { type: "string", description: "" },
	reference_images: { type: "array", items: { type: "string" }, maxItems: 9, description: "" },
	reference_videos: { type: "array", items: { type: "string" }, maxItems: 3, description: "" },
	reference_audios: { type: "array", items: { type: "string" }, maxItems: 3, description: "" },
	include_reference_video_audio: { type: "boolean", description: "", default: true },
	reference_image_size: { type: "string", enum: ["match", "max"], description: "" },
	duration_seconds: { type: "number", description: "", minimum: 0.001, maximum: 10000 },
	width: { type: "integer", description: "", minimum: 16, maximum: 16384 },
	height: { type: "integer", description: "", minimum: 16, maximum: 16384 },
	steps: { type: "integer", description: "", minimum: 1, maximum: 10000 },
	guidance: { type: "number", description: "", minimum: 0, maximum: 100 },
	negative_prompt: { type: "string", description: "" },
	sampler: { type: "string", description: "" },
	scheduler: { type: "string", description: "" },
	seed: { type: "integer", description: "", minimum: -1, maximum: Number.MAX_SAFE_INTEGER },
	include_audio: { type: "boolean", description: "" },
}

export const videoTools: BuiltinTool[] = [
	{
		name: "generate_video",
		definition: {
			type: "function",
			function: {
				name: "generate_video",
				description: "",
				parameters: {
					type: "object",
					additionalProperties: false,
					required: ["prompt"],
					properties: generationProperties,
				},
			},
		},
		execute: (args, ctx) => generate(args, ctx, false),
	},
	{
		name: "generate_clara_animation",
		definition: {
			type: "function",
			function: {
				name: "generate_clara_animation",
				description: "",
				parameters: {
					type: "object",
					additionalProperties: false,
					required: ["prompt"],
					properties: {
						...generationProperties,
						reference_images: generationProperties.reference_images,
					},
				},
			},
		},
		execute: (args, ctx) => generate(args, ctx, true),
	},
]
