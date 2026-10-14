import { createHash, randomInt, randomUUID } from "node:crypto"
import { readFile, stat } from "node:fs/promises"
import { dirname, isAbsolute, join } from "node:path"
import { appRoot } from "../core/app-root"
import {
	getAsset,
	getAssetLocalPath,
	readImageDimensions,
	saveAssetFile,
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
				parameters = parsed as Record<string, unknown>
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

export async function completeVideo(job: VideoJob, origin?: MediaProvenance): Promise<ToolResult | null> {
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
		const asset = await saveAssetFile(result.video_path, "video.mp4", "video/mp4", provenance)
		const thumbnail = await saveAssetFile(result.thumbnail_path, "video-preview.png", "image/png", provenance)
		return {
			ok: true,
			text: llmString("tool_results.video.generated", { id: job.id, url: asset.url }),
			attachments: [{ assetId: asset.id, alt: "Generated video" }],
			data: {
				...result,
				video_job_id: job.id,
				asset_id: asset.id,
				url: asset.url,
				thumbnail_asset_id: thumbnail.id,
				thumbnail_url: thumbnail.url,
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
			if (!(key in generationProperties)) throw new Error(`Unsupported Ref2VA option: ${key}`)
		let prompt = requiredStringArg(args.prompt, "prompt").trim()
		let profile: Record<string, unknown> | undefined
		const images: Awaited<ReturnType<typeof reference>>[] = []
		if (clara) {
			const folder = join(appRoot(), "data", "video")
			profile = JSON.parse(await readFile(join(folder, "clara-visual-profile.json"), "utf8")) as Record<
				string,
				unknown
			>
			if (
				!Number.isInteger(profile.version) ||
				Number(profile.version) < 1 ||
				profile.reference !== "clara-reference.webp"
			)
				throw new Error("Invalid Clara visual profile")
			for (const key of ["identity", "style", "anatomy", "motion"])
				requiredStringArg(profile[key], `profile.${key}`)
			const image = await reference(join(folder, "clara-reference.webp"))
			if (createHash("sha256").update(image.bytes).digest("hex") !== profile.reference_sha256)
				throw new Error("Clara's character reference does not match her saved visual profile")
			images.push(image)
			prompt = [
				profile.identity,
				`Action and setting: ${prompt}`,
				profile.style,
				profile.anatomy,
				profile.motion,
			].join("\n\n")
		}
		if (prompt.length > 16000) throw new Error("Combined prompt must be at most 16000 characters")
		const defaults = profile?.defaults as Record<string, unknown> | undefined
		if (clara && (!defaults || typeof defaults !== "object" || Array.isArray(defaults)))
			throw new Error("Clara visual profile has no valid defaults")
		const input: VideoRequest = {
			id,
			prompt,
			width: number(args.width, "width", Number(defaults?.width ?? 1024), 32, 16384),
			height: number(args.height, "height", Number(defaults?.height ?? 608), 32, 16384),
			duration_seconds: number(
				args.duration_seconds,
				"duration_seconds",
				Number(defaults?.duration_seconds ?? 4),
				1,
				15,
				false,
			),
			steps: number(args.steps, "steps", Number(defaults?.steps ?? 5), 1, 10000),
			guidance: number(args.guidance, "guidance", 1, 0, 100, false),
			seed: number(args.seed, "seed", randomInt(2147483648), 0, Number.MAX_SAFE_INTEGER),
			include_audio: optionalBooleanArg(args.include_audio, "include_audio") ?? true,
			include_reference_video_audio:
				optionalBooleanArg(args.include_reference_video_audio, "include_reference_video_audio") ?? true,
			...(profile ? { profile } : {}),
		}
		if (input.width % 32 || input.height % 32) throw new Error("Dimensions must be multiples of 32")
		if (Math.abs(input.duration_seconds * 24 - Math.round(input.duration_seconds * 24)) > 1e-6)
			throw new Error("Duration must represent a whole number of frames at 24 fps")
		const size = optionalStringArg(args.reference_image_size, "reference_image_size") ?? "match"
		if (size !== "match" && size !== "max") throw new Error("reference_image_size must be match or max")
		input.reference_image_size = size
		const negative = optionalStringArg(args.negative_prompt, "negative_prompt")
		if (negative !== undefined) input.negative_prompt = negative
		for (const name of ["sampler", "scheduler"] as const) {
			const value = optionalStringArg(args[name], name)
			if (value !== undefined) input[name] = requiredStringArg(value, name)
		}
		const imagePaths = [...referencePaths(args.reference_images, "reference_images")]
		const legacy = optionalStringArg(args.reference_image, "reference_image")
		if (legacy !== undefined) imagePaths.unshift(requiredStringArg(legacy, "reference_image"))
		const videoPaths = referencePaths(args.reference_videos, "reference_videos")
		const audioPaths = referencePaths(args.reference_audios, "reference_audios")
		if (
			images.length + imagePaths.length > 9 ||
			videoPaths.length > 3 ||
			audioPaths.length > 3 ||
			images.length + imagePaths.length + videoPaths.length + audioPaths.length > 12
		)
			throw new Error(
				"MiniMax H3 supports at most 9 images, 3 videos, 3 audio clips and 12 reference files total (including Clara's reference)",
			)
		const load = async (path: string, kind: "image" | "video" | "audio") => {
			if (isAbsolute(path)) return reference(path, kind)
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
		if (!clara && images.length === 1 && !prompt.includes("<Picture 1>"))
			input.prompt = `Use <Picture 1> as the visual reference.\n\n${prompt}`
		await submitVideo(input, ctx?.signal)
	}
	if (ctx?.parentJobId)
		return { ok: true, text: llmString("tool_results.video.pending", { id }), data: { video_job_id: id } }
	const completed = await waitForVideo(id, ctx?.signal)
	return (await completeVideo(completed, {
		tool: clara ? "generate_clara_animation" : "generate_video",
		prompt: typeof args.prompt === "string" ? args.prompt : null,
		job_id: ctx?.parentJobId ?? null,
		session_id: ctx?.sessionId ?? null,
		parameters: { ...args },
	}))!
}

const generationProperties = {
	prompt: { type: "string", description: "" },
	reference_image: { type: "string", description: "" },
	reference_images: { type: "array", items: { type: "string" }, maxItems: 9, description: "" },
	reference_videos: { type: "array", items: { type: "string" }, maxItems: 3, description: "" },
	reference_audios: { type: "array", items: { type: "string" }, maxItems: 3, description: "" },
	include_reference_video_audio: { type: "boolean", description: "", default: true },
	reference_image_size: { type: "string", enum: ["match", "max"], description: "" },
	duration_seconds: { type: "number", description: "", minimum: 1, maximum: 15 },
	width: { type: "integer", description: "", minimum: 32, maximum: 16384 },
	height: { type: "integer", description: "", minimum: 32, maximum: 16384 },
	steps: { type: "integer", description: "", minimum: 1, maximum: 10000 },
	guidance: { type: "number", description: "", minimum: 0, maximum: 100 },
	negative_prompt: { type: "string", description: "" },
	sampler: { type: "string", description: "" },
	scheduler: { type: "string", description: "" },
	seed: { type: "integer", description: "", minimum: 0, maximum: Number.MAX_SAFE_INTEGER },
	include_audio: { type: "boolean", description: "", default: true },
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
						reference_images: { ...generationProperties.reference_images, maxItems: 8 },
					},
				},
			},
		},
		execute: (args, ctx) => generate(args, ctx, true),
	},
]
