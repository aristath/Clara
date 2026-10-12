import { createHash, randomInt, randomUUID } from "node:crypto"
import { readFile, stat } from "node:fs/promises"
import { isAbsolute, join } from "node:path"
import { appRoot } from "../core/app-root"
import { getAssetLocalPath, readImageDimensions, saveAssetFile, sniffMime } from "../chat/assets"
import { submitVideo, videoJobStatus, waitForVideo, type VideoJob, type VideoRequest } from "../integrations/videogen"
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
	if (result < min || result > max || (integer && !Number.isInteger(result)))
		throw new Error(`${name} must be ${integer ? "an integer" : "a number"} from ${min} to ${max}`)
	return result
}
async function reference(path: string): Promise<{ bytes: Buffer; mime: string }> {
	const info = await stat(path)
	if (!info.isFile() || info.size > 20 * 1024 * 1024)
		throw new Error("Reference must be an image file at most 20 MiB")
	const bytes = await readFile(path)
	const mime = sniffMime(bytes)
	if (!mime || !["image/png", "image/jpeg", "image/webp"].includes(mime))
		throw new Error("Reference must be PNG, JPEG or WebP")
	const dims = readImageDimensions(bytes, mime)
	if (!dims.width || !dims.height) throw new Error("Cannot read reference image dimensions")
	return { bytes, mime }
}

export async function completeVideo(job: VideoJob): Promise<ToolResult | null> {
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
		const asset = await saveAssetFile(result.video_path, "video.mp4", "video/mp4")
		const thumbnail = await saveAssetFile(result.thumbnail_path, "video-preview.png", "image/png")
		return {
			ok: true,
			text: llmString("tool_results.video.generated", { id: job.id, url: asset.url }),
			attachments: [{ assetId: asset.id, alt: "Generated video" }],
			data: {
				...result,
				video_job_id: job.id,
				asset_id: asset.id,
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

async function generate(
	args: Record<string, unknown>,
	ctx: ToolContext | undefined,
	clara: boolean,
): Promise<ToolResult> {
	ctx?.signal?.throwIfAborted()
	// The durable tool job ID doubles as the backend's idempotency key. Recovery
	// observes an existing job before reading today's profile or reference bytes.
	const id = ctx?.parentJobId ?? randomUUID()
	const job = await videoJobStatus(id, ctx?.signal)
	if (!job) {
		let prompt = requiredStringArg(args.prompt, "prompt").trim()
		if (prompt.length > 12000) throw new Error("Prompt must be at most 12000 characters")
		const input: VideoRequest = {
			id,
			prompt,
			width: number(args.width, "width", 1024, 256, 1536),
			height: number(args.height, "height", 608, 256, 1536),
			duration_seconds: number(args.duration_seconds, "duration_seconds", 4, 1, 10, false),
			steps: number(args.steps, "steps", 5, 1, 30),
			seed: number(args.seed, "seed", randomInt(2147483648), 0, 2147483647),
			include_audio: optionalBooleanArg(args.include_audio, "include_audio") ?? true,
		}
		if (input.width % 32 || input.height % 32 || input.width * input.height > 1024 * 608)
			throw new Error("Dimensions must be multiples of 32 with at most 622592 pixels total")
		if (Math.abs(input.duration_seconds * 24 - Math.round(input.duration_seconds * 24)) > 1e-6)
			throw new Error("Duration must represent a whole number of frames at 24 fps")
		let image: Awaited<ReturnType<typeof reference>> | undefined
		if (clara) {
			for (const key of Object.keys(args))
				if (!["prompt", "duration_seconds", "seed", "include_audio"].includes(key))
					throw new Error(`Clara animation does not accept ${key}`)
			const folder = join(appRoot(), "data", "video")
			const profile = JSON.parse(await readFile(join(folder, "clara-visual-profile.json"), "utf8")) as Record<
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
			image = await reference(join(folder, "clara-reference.webp"))
			if (createHash("sha256").update(image.bytes).digest("hex") !== profile.reference_sha256)
				throw new Error("Clara's character reference does not match her saved visual profile")
			input.profile = profile
			const defaults = profile.defaults as Record<string, unknown> | undefined
			if (!defaults) throw new Error("Clara visual profile has no defaults")
			input.width = number(defaults.width, "profile.width", 1024, 256, 1536)
			input.height = number(defaults.height, "profile.height", 608, 256, 1536)
			input.steps = number(defaults.steps, "profile.steps", 5, 1, 30)
			input.duration_seconds = number(
				args.duration_seconds ?? defaults.duration_seconds,
				"duration_seconds",
				4,
				1,
				10,
				false,
			)
			prompt = [
				profile.identity,
				`Action and setting: ${prompt}`,
				profile.style,
				profile.anatomy,
				profile.motion,
			].join("\n\n")
		} else {
			const path = optionalStringArg(args.reference_image, "reference_image")
			if (path) {
				image = await reference(isAbsolute(path) ? path : getAssetLocalPath(path))
				if (!prompt.includes("<Picture 1>"))
					prompt = `Use the character identity and appearance from <Picture 1>.\n\n${prompt}`
			}
		}
		input.prompt = prompt
		if (input.width % 32 || input.height % 32 || input.width * input.height > 1024 * 608)
			throw new Error("Visual profile dimensions exceed the video limits")
		if (Math.abs(input.duration_seconds * 24 - Math.round(input.duration_seconds * 24)) > 1e-6)
			throw new Error("Visual profile duration must represent whole frames at 24 fps")
		if (image) input.reference = { mime: image.mime, base64: image.bytes.toString("base64") }
		await submitVideo(input, ctx?.signal)
	}
	if (ctx?.parentJobId)
		return { ok: true, text: llmString("tool_results.video.pending", { id }), data: { video_job_id: id } }
	const completed = await waitForVideo(id, ctx?.signal)
	return (await completeVideo(completed))!
}

const duration = { type: "number", description: "", minimum: 1, maximum: 10 }
const seed = { type: "integer", description: "", minimum: 0, maximum: 2147483647 }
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
					properties: {
						prompt: { type: "string", description: "" },
						reference_image: { type: "string", description: "" },
						duration_seconds: duration,
						width: { type: "integer", description: "", minimum: 256, maximum: 1536 },
						height: { type: "integer", description: "", minimum: 256, maximum: 1536 },
						steps: { type: "integer", description: "", minimum: 1, maximum: 30 },
						seed,
						include_audio: { type: "boolean", description: "", default: true },
					},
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
						prompt: { type: "string", description: "" },
						duration_seconds: duration,
						seed,
						include_audio: { type: "boolean", description: "", default: true },
					},
				},
			},
		},
		execute: (args, ctx) => generate(args, ctx, true),
	},
]
