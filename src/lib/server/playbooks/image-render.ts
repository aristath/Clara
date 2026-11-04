import { JobStorageError } from "../tools/jobs/records"
import { createHash } from "node:crypto"
import { normalizeBoolean } from "../tools/argument-normalization"
import { visibleMediaRecords } from "../chat/media-catalog"
import { readFile, stat, mkdir, writeFile, rm, open } from "node:fs/promises"
import { resolve, join, dirname } from "node:path"
import { userDataDir } from "../core/users"
import { expandPath } from "../core/workspace"
import { getAppHandle } from "../core/app-store"
import { getToolJobStore } from "../tools/jobs/runtime-store"
import { invocationFingerprint } from "../tools/jobs/invocation"
import { assertToolAllowed } from "../tools/permissions"
import { loadSettings } from "../core/settings"
import {
	generateImage,
	ImageOutcomeUnknownError,
	type ImagePipeline,
	type ImagePipelineResult,
} from "../integrations/imagegen"
import { displayGeneratedMedia } from "../display/generated-media"
import {
	getAsset,
	getAssetPath,
	inheritedMediaNsfw,
	readImageDimensions,
	saveProducedAssetBuffer,
	sniffMime,
} from "../chat/assets"
import { requiredStringArg, type ToolResult } from "../tools/types"
import { llmString } from "../llm/strings"
import type { ToolJob } from "../tools/jobs/store"

async function syncDirectory(path: string) {
	const handle = await open(path, "r")
	try {
		await handle.sync()
	} finally {
		await handle.close()
	}
}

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
	return {
		path,
		buffer,
		mime,
		width,
		height,
		sha256: createHash("sha256").update(buffer).digest("hex"),
		nsfw: inheritedMediaNsfw(undefined, [path]),
	}
}

/** Pixel inspection and ownership stay in Core; edit sizing belongs to the playbook. */
export async function imageSource(input: string) {
	const { buffer: _buffer, mime: _mime, ...info } = await sourceImage(requiredStringArg(input, "input_path"))
	return info
}

export interface ImageRenderRequest {
	operation: "generate" | "edit"
	prompt: string
	model_id: string
	input_path?: string
	source_sha256?: string
	nsfw: boolean
	filename: string
	alt: string
	pipeline: ImagePipeline
	settings: Record<string, unknown>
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
	const directory = join(userDataDir(), "image-renders", job.id)
	const clearArtifacts = async () => {
		try {
			await rm(directory, { recursive: true, force: true })
		} catch (error) {
			console.warn(`Image ${job.id} was saved; temporary file cleanup needs repair:`, error)
		}
	}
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
		await clearArtifacts()
		return finishImage(asset, args, String(saved.provenance?.backend_job_id ?? job.id), signal)
	}
	const store = getToolJobStore()
	let checkpoint = store.readCheckpoint<{
		started: boolean
		input?: Record<string, unknown>
		result?: ImagePipelineResult
	}>(job.id, "image-submission.json")
	if (checkpoint) {
		const started = normalizeBoolean(checkpoint.started)
		if (typeof started !== "boolean")
			return {
				ok: false,
				text: "Image execution checkpoint is damaged; repair the retained job before retrying",
				data: { outcomeUnknown: true, image_job_id: job.id },
			}
		checkpoint.started = started
		if (started && !checkpoint.result) {
			try {
				await stat(directory)
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error
				return {
					ok: false,
					text: "Image execution files are unavailable; restore the retained job before retrying",
					data: { outcomeUnknown: true, image_job_id: job.id },
				}
			}
		}
	}
	if (!checkpoint?.started && !checkpoint?.result) {
		await mkdir(directory, { recursive: true })
		// Persist the directory links before a durable job can point at script receipts.
		for (const path of [directory, dirname(directory), userDataDir()]) {
			await syncDirectory(path)
		}
	}
	let result = checkpoint?.result
	if (!result) {
		const started = checkpoint?.started
		const settings = { ...args.settings }
		if (args.input_path && !started) {
			const source = await sourceImage(requiredStringArg(args.input_path, "input_path"))
			if (args.source_sha256 !== undefined && source.sha256 !== args.source_sha256)
				throw new Error("The original source image has changed; restore its recorded bytes before regenerating")
			await mkdir(directory, { recursive: true })
			const path = join(
				directory,
				"source" + (source.mime === "image/png" ? ".png" : source.mime === "image/jpeg" ? ".jpg" : ".webp"),
			)
			await writeFile(path, source.buffer, { flush: true })
			await syncDirectory(directory)
			settings.input_path = path
		} else if (args.input_path) {
			// The frozen request keeps the retained source path after a restart.
			const previous = checkpoint?.input
			if (!previous)
				throw new Error("Image execution inputs are damaged; restore the retained job before retrying")
			Object.assign(settings, previous)
		}
		if (!started) {
			checkpoint = { started: true, input: settings }
			store.saveCheckpoint(job.id, { "image-submission.json": checkpoint })
		}
		try {
			result = await generateImage({ pipeline: args.pipeline, settings }, { directory, signal })
			store.saveCheckpoint(job.id, { "image-submission.json": { ...checkpoint, result } })
		} catch (error) {
			if (error instanceof ImageOutcomeUnknownError)
				return { ok: false, text: error.message, data: { outcomeUnknown: true, image_job_id: job.id } }
			throw error
		}
	}
	let buffer: Buffer
	try {
		buffer = await readFile(result.path)
	} catch (error) {
		console.warn(`Image ${job.id} output is retained for recovery:`, error)
		throw new JobStorageError(
			`Image output needs repair before import: ${error instanceof Error ? error.message : String(error)}`,
			{ cause: error },
		)
	}
	const mime = sniffMime(buffer)
	if (!mime?.startsWith("image/") || mime !== result.mimeType)
		throw new Error("Image pipeline returned invalid image bytes")
	const dimensions = readImageDimensions(buffer, mime)
	if (!dimensions.width || !dimensions.height) throw new Error("Image pipeline returned invalid image dimensions")

	const generation = args.parameters.image_generation as Record<string, unknown> | undefined
	const generationParameters = generation?.parameters as Record<string, unknown> | undefined
	let asset: Awaited<ReturnType<typeof saveProducedAssetBuffer>>
	try {
		asset = await saveProducedAssetBuffer(buffer, {
			id: job.id,
			filename: args.filename,
			mimeType: result.mimeType,
			nsfw: args.nsfw,
			source: "tool",
			provenance: {
				tool,
				render_job_id: job.id,
				render_request_sha256: renderHash,
				invocation_id: invocation,
				request_sha256: invocationFingerprint(origin?.args ?? args.parameters),
				prompt,
				job_id: origin?.id ?? job.id,
				session_id: origin?.owner.sessionId ?? job.owner.sessionId ?? null,
				parameters: {
					...args.parameters,
					...dimensions,
					...result.parameters,
					...(generation
						? {
								image_generation: {
									...generation,
									parameters: { ...generationParameters, ...result.parameters },
								},
							}
						: {}),
					model_id: args.model_id,
					pipeline_job_id: result.job_id ?? null,
				},
			},
		})
	} catch (error) {
		return {
			ok: false,
			text: `Image job ${job.id} completed, but Clara could not store its image. Inspect this backend job; do not generate a duplicate automatically. ${error instanceof Error ? error.message : String(error)}`,
			data: { outcomeUnknown: true, image_job_id: job.id, backend_status: "completed" },
		}
	}
	await clearArtifacts()
	return finishImage(asset, args, job.id, signal)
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
