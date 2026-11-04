import { mediaCatalog, visibleMediaRecord, visibleMediaRecords } from "../chat/media-catalog"
import { invocationFingerprint } from "../tools/jobs/invocation"
import { displayGeneratedMedia } from "../display/generated-media"
import { readFile, stat } from "node:fs/promises"
import { dirname, isAbsolute, join } from "node:path"
import { expandPath } from "../core/workspace"
import { getAppHandle } from "../core/app-store"
import { getToolJobStore } from "../tools/jobs/runtime-store"
import { assertToolAllowed } from "../tools/permissions"
import { loadSettings } from "../core/settings"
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
	type VideoJob,
	type VideoRequest,
	MAX_VIDEO_REQUEST_BYTES,
} from "../integrations/videogen"
import { llmString } from "../llm/strings"
import { requiredStringArg, type ToolResult } from "../tools/types"
import type { ToolJob } from "../tools/jobs/store"
import { JobStorageError } from "../tools/jobs/records"
import { MediaPublishedError } from "../chat/media-records"
import { GoTransportError } from "../core/go-engine"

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
			/* An incomplete sidecar does not replace the saved input metadata. */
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
		const saved = visibleMediaRecords().find(
			({ record, shared }) =>
				!shared && record.mimeType === "video/mp4" && record.provenance?.backend_job_id === job.id,
		)?.record
		const asset =
			(saved ? getAsset(saved.id) : null) ??
			(await saveAssetFile(result.video_path, "video.mp4", "video/mp4", provenance, nsfw))
		const preview = visibleMediaRecords().find(
			({ record, shared }) =>
				!shared && record.mimeType === "image/png" && record.provenance?.backend_job_id === job.id,
		)?.record
		const thumbnail =
			(preview ? getAsset(preview.id) : null) ??
			(await saveAssetFile(result.thumbnail_path, "video-preview.png", "image/png", provenance, nsfw))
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
		if (
			error instanceof MediaPublishedError ||
			(error instanceof GoTransportError && error.recoverable) ||
			typeof (error as NodeJS.ErrnoException)?.errno === "number"
		) {
			const message = `Video job ${job.id} is complete; media publication is pending local storage recovery. ${error instanceof Error ? error.message : String(error)}`
			console.warn(message)
			throw new JobStorageError(message, { cause: error })
		}
		throw new Error(
			`Video job ${job.id} completed, but Clara could not store its media. Do not generate a duplicate.`,
			{ cause: error },
		)
	}
}

/** Return saved source metadata; the editable playbook decides how to use it. */
export function videoSource(source: string) {
	const path = expandPath(requiredStringArg(source, "start_frame"))
	const visible = isAbsolute(path)
		? visibleMediaRecords().find(({ record }) => getAssetLocalPath(record.id) === path)
		: visibleMediaRecord(source)
	const image = visible?.record
	return image?.mimeType.startsWith("image/")
		? {
				asset_id: image.id,
				tool: image.provenance?.tool,
				styles:
					image.provenance?.parameters?.styles ??
					(image.provenance?.parameters?.style ? [image.provenance.parameters.style] : []),
			}
		: null
}

export function videoOrigin(job: ToolJob): MediaProvenance {
	const event = getAppHandle()
		.listPlaybookRunEvents(job.owner.runId)
		.find((e) => e.eventType === "tool_origin")
	const id = (event?.payload as { jobId?: string } | undefined)?.jobId
	const candidate = getToolJobStore().get(id ?? job.owner.runId)
	const origin = candidate?.name === "generate_video" ? candidate : job
	return {
		tool: "generate_video",
		invocation_id: `${origin.owner.runId}:${origin.callId}`,
		request_sha256: invocationFingerprint(origin.args),
		job_id: origin.id,
		session_id: origin.owner.sessionId ?? null,
		prompt: typeof job.args.prompt === "string" ? job.args.prompt : null,
		parameters: job.args.parameters as Record<string, unknown>,
	}
}

/** Private durable backend job. Public video generation always goes through its playbook. */
export async function renderVideo(job: ToolJob, signal: AbortSignal): Promise<ToolResult> {
	assertToolAllowed(
		{ profile: job.owner.profile ?? "chat", sessionId: job.owner.sessionId, settings: await loadSettings() },
		"generate_video",
	)
	const store = getToolJobStore()
	const cancelled = () => job.cancelRequested === true || store.getMetadata(job.id)?.cancelRequested === true
	const cancelledResult: ToolResult = {
		ok: false,
		text: `Video request ${job.id} cancelled before submission.`,
		data: { cancelled: true, video_job_id: job.id },
	}
	let submission = store.readCheckpoint<{ input: VideoRequest } | { accepted: true }>(job.id, "video-submission.json")
	let existing: VideoJob | null = null
	if (submission) {
		try {
			existing = await videoJobStatus(job.id, signal)
		} catch (error) {
			if (signal.aborted) throw error
			return {
				ok: true,
				text: `Video job ${job.id} is awaiting backend observation.`,
				data: { video_job_id: job.id },
			}
		}
	}
	if (existing) {
		if (submission && !("accepted" in submission))
			store.saveCheckpoint(job.id, { "video-submission.json": { accepted: true } })
	} else {
		if (submission && "accepted" in submission)
			return {
				ok: false,
				text: `Accepted video job ${job.id} is missing; inspect it before generating again.`,
				data: { outcomeUnknown: true, video_job_id: job.id },
			}
		if (cancelled()) return cancelledResult
		if (!submission) {
			const { parameters: _parameters, ...request } = job.args
			const input = { ...request, id: job.id } as VideoRequest
			requiredStringArg(input.prompt, "prompt")
			const encode = async (source: string, kind: "image" | "video" | "audio") => {
				const expanded = expandPath(source)
				let path = expanded,
					hint: string | undefined
				if (!isAbsolute(expanded)) {
					const asset = getAsset(source)
					if (!asset?.mimeType.startsWith(`${kind}/`))
						throw new Error(`Reference must be an owned ${kind} asset`)
					path = getAssetLocalPath(source)
					hint = asset.mimeType
				}
				const value = await reference(path, kind, hint)
				return { mime: value.mime, base64: value.bytes.toString("base64") }
			}
			for (const key of ["start_frame", "end_frame"] as const)
				if (input[key] !== undefined) input[key] = await encode(requiredStringArg(input[key], key), "image")
			for (const [key, kind] of [
				["reference_images", "image"],
				["reference_videos", "video"],
				["reference_audios", "audio"],
			] as const) {
				const paths = input[key] as unknown as string[] | undefined
				if (paths) input[key] = await Promise.all(paths.map((path) => encode(path, kind)))
			}
			if (Buffer.byteLength(JSON.stringify(input)) > MAX_VIDEO_REQUEST_BYTES)
				throw new Error(
					"Video request exceeds the backend's 512 MiB transport limit; use smaller reference files",
				)
			submission = { input }
			// Freeze bytes and settings before transport; recovery uses this exact idempotent request.
			store.saveCheckpoint(job.id, { "video-submission.json": submission })
		}
		await (await import("../integrations/subconcious")).releaseGpuForMedia(signal)
		try {
			await submitVideo(submission.input, signal, () => {
				if (cancelled()) throw new DOMException("Video request cancelled before submission", "AbortError")
			})
			store.saveCheckpoint(job.id, { "video-submission.json": { accepted: true } })
		} catch (error) {
			if (error instanceof DOMException && error.name === "AbortError" && cancelled()) return cancelledResult
			if (!(error instanceof Error) || !(error as Error & { outcomeUnknown?: boolean }).outcomeUnknown)
				throw error
			// Submission may have succeeded; the existing external-job poller observes this same ID.
		}
	}
	return { ok: true, text: llmString("tool_results.video.pending", { id: job.id }), data: { video_job_id: job.id } }
}
