import { visibleMediaRecords } from "../chat/media-catalog"
import { readFile, stat } from "node:fs/promises"
import { resolve } from "node:path"
import { expandPath } from "../core/workspace"
import { getAppHandle } from "../core/app-store"
import { getToolJobStore } from "../tools/jobs/runtime-store"
import { invocationFingerprint } from "../tools/jobs/invocation"
import { assertToolAllowed } from "../tools/permissions"
import { loadSettings } from "../core/settings"
import { generateImage, ImageOutcomeUnknownError, type ImageSubmission } from "../integrations/imagegen"
import { displayGeneratedMedia } from "../display/generated-media"
import {
	getAsset,
	getAssetPath,
	inheritedMediaNsfw,
	readImageDimensions,
	saveAssetBuffer,
	sniffMime,
} from "../chat/assets"
import { requiredStringArg, type ToolResult } from "../tools/types"
import { llmString } from "../llm/strings"
import type { ToolJob } from "../tools/jobs/store"

async function sourceImage(input: string) {
	const path = getAssetPath(input) ?? resolve(expandPath(input))
	const info = await stat(path)
	if (!info.isFile() || info.size > 32 * 1024 * 1024) throw new Error("Source must be an image file at most 32 MiB")
	const buffer = await readFile(path)
	const mime = sniffMime(buffer)
	if (!mime || !["image/png", "image/jpeg", "image/webp"].includes(mime))
		throw new Error("Source image must be PNG, JPEG, or WebP")
	const { width, height } = readImageDimensions(buffer, mime)
	if (!width || !height) throw new Error("Cannot read source image dimensions")
	return { path, buffer, width, height, nsfw: inheritedMediaNsfw(undefined, [path]) }
}

/** Pixel inspection and ownership stay in Core; edit sizing belongs to the playbook. */
export async function imageSource(input: string) {
	const { buffer: _buffer, ...info } = await sourceImage(requiredStringArg(input, "input_path"))
	return info
}

export interface ImageRenderRequest {
	operation: "generate" | "edit"
	prompt: string
	model: string
	model_id: string
	input_path?: string
	width: number
	height: number
	steps: number
	guidance: number
	seed: number
	explicit: boolean
	nsfw: boolean
	style?: { id: string; filename: string; strength: number; trigger?: string }
	reid_strength?: number
	negative_prompt?: string
	transparent_background?: boolean
	sampler: string
	scheduler: string
	filename: string
	alt: string
	parameters: Record<string, unknown>
}

/** Internal durable render job; it is never registered as a public model tool. */
export async function renderImage(job: ToolJob, signal: AbortSignal): Promise<ToolResult> {
	const args = job.args as unknown as ImageRenderRequest
	const edit = args.operation === "edit"
	if (!edit && args.operation !== "generate") throw new Error("Unknown image operation")
	const tool = edit ? "edit_image" : "generate_image"
	assertToolAllowed(
		{ profile: job.owner.profile ?? "chat", sessionId: job.owner.sessionId, settings: await loadSettings() },
		tool,
	)
	const prompt = requiredStringArg(args.prompt, "prompt")
	const originEvent = getAppHandle()
		.listPlaybookRunEvents(job.owner.runId)
		.find((event) => event.eventType === "tool_origin")
	const originId = (originEvent?.payload as { jobId?: unknown } | undefined)?.jobId
	const candidate = getToolJobStore().get(typeof originId === "string" ? originId : job.owner.runId)
	const origin = candidate && ["generate_image", "edit_image"].includes(candidate.name) ? candidate : null
	const invocation = origin ? `${origin.owner.runId}:${origin.callId}` : `${job.owner.runId}:${job.callId}`
	const renderHash = invocationFingerprint(job.args)
	const saved = visibleMediaRecords().find(
		({ record, shared }) =>
			!shared &&
			record.provenance?.render_job_id === job.id &&
			record.provenance.render_request_sha256 === renderHash,
	)?.record
	if (saved) {
		const asset = getAsset(saved.id)
		if (!asset) throw new Error("Saved image is unavailable; restore its metadata before retrying this job")
		return finishImage(asset, args, String(saved.provenance?.backend_job_id ?? ""), signal)
	}
	const submission = getToolJobStore().readCheckpoint<ImageSubmission>(job.id, "image-submission.json")
	const source =
		edit && !submission?.started ? await sourceImage(requiredStringArg(args.input_path, "input_path")) : undefined
	if (!submission?.started) await (await import("../integrations/subconcious")).releaseGpuForMedia(signal)
	let result: Awaited<ReturnType<typeof generateImage>>
	try {
		result = await generateImage(
			{
				prompt,
				model: requiredStringArg(args.model, "model"),
				explicit: args.explicit,
				style: args.style,
				reidStrength: args.reid_strength,
				sourceImage: source?.buffer,
				width: args.width,
				height: args.height,
				steps: args.steps,
				guidance: args.guidance,
				seed: args.seed,
				negativePrompt: args.negative_prompt,
				transparentBackground: args.transparent_background,
				sampler: args.sampler,
				scheduler: args.scheduler,
			},
			{
				signal,
				submission: {
					get: () => submission,
					set: (value) => getToolJobStore().saveCheckpoint(job.id, { "image-submission.json": value }),
				},
			},
		)
	} catch (error) {
		if (error instanceof ImageOutcomeUnknownError)
			return { ok: false, text: error.message, data: { outcomeUnknown: true, image_job_id: error.jobId } }
		throw error
	}
	let asset: Awaited<ReturnType<typeof saveAssetBuffer>>
	try {
		asset = await saveAssetBuffer(result.buffer, {
			filename: args.filename,
			mimeType: "image/png",
			nsfw: args.nsfw,
			source: "tool",
			provenance: {
				tool,
				render_job_id: job.id,
				render_request_sha256: renderHash,
				invocation_id: invocation,
				request_sha256: invocationFingerprint(origin?.args ?? args.parameters),
				prompt: result.prompt ?? prompt,
				job_id: origin?.id ?? job.id,
				backend_job_id: result.jobId,
				session_id: origin?.owner.sessionId ?? job.owner.sessionId ?? null,
				parameters: {
					...args.parameters,
					width: args.width,
					height: args.height,
					steps: args.steps,
					guidance: args.guidance,
					seed: result.seed ?? args.seed,
					model: result.model ?? args.model,
					model_id: args.model_id,
					...(result.backend ? { backend: result.backend } : {}),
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
	return finishImage(asset, args, result.jobId, signal)
}

async function finishImage(
	asset: NonNullable<ReturnType<typeof getAsset>>,
	args: ImageRenderRequest,
	backendJobId: string,
	signal: AbortSignal,
): Promise<ToolResult> {
	const edit = args.operation === "edit"
	const display = await displayGeneratedMedia(asset.id, signal)
	return {
		ok: true,
		text: llmString(edit ? "tool_results.image.edited" : "tool_results.image.generated", {
			alt: args.alt,
			url: asset.url,
			asset_id: asset.id,
			job_id: backendJobId,
			warnings: display.ok ? "" : llmString("tool_results.media.display_failed", { error: display.error }),
		}),
		attachments: [{ assetId: asset.id, alt: args.alt }],
		data: { asset_id: asset.id, url: asset.url, image_job_id: backendJobId, nsfw: args.nsfw, display },
	}
}
