import runtime from "../core/runtime-config.ts"
import { VIDEO_MODELS, type VideoModelId } from "./video-config"
import { setTimeout as delay } from "node:timers/promises"

export const VIDEO_MODEL = "minimax_h3_ref2va_pruned-Q4_K_M.gguf"
export const VIDEO_ENCODER = "qwen3vl_32b_minimax_h3-Q4_K_M.gguf"
export const MAX_VIDEO_REQUEST_BYTES = 512 * 1024 * 1024
export interface VideoReference {
	mime: string
	base64: string
}
export interface VideoRequest {
	id: string
	model?: VideoModelId
	start_frame?: VideoReference
	end_frame?: VideoReference
	fps?: number
	frames?: number
	provenance?: Record<string, unknown>
	[key: string]: unknown
	prompt: string
	width: number
	height: number
	duration_seconds: number
	steps: number
	seed: number
	include_audio: boolean
	reference?: { mime: string; base64: string }
	reference_images?: VideoReference[]
	reference_videos?: VideoReference[]
	reference_audios?: VideoReference[]
	include_reference_video_audio?: boolean
	reference_image_size?: "match" | "max"
	guidance?: number
	negative_prompt?: string
	sampler?: string
	scheduler?: string
	profile?: Record<string, unknown>
}
export interface VideoJob {
	id: string
	status: "queued" | "running" | "succeeded" | "failed" | "cancelled" | "unknown"
	error?: string
	result?: {
		video_path: string
		thumbnail_path: string
		report_path: string
		width: number
		height: number
		duration_seconds: number
		[key: string]: unknown
	}
}

function baseUrl(): string {
	return runtime.services.videoBaseUrl.replace(/\/$/, "")
}
function jobPath(id: string): string {
	if (!/^[a-zA-Z0-9_-]{1,100}$/.test(id)) throw new Error("Invalid video job ID")
	return `/jobs/${id}`
}
function parseJob(value: unknown, id: string): VideoJob {
	const job = value as VideoJob | null
	if (job?.id !== id || !["queued", "running", "succeeded", "failed", "cancelled", "unknown"].includes(job.status))
		throw new Error("Video backend returned an invalid job receipt; do not submit a duplicate")
	return job
}
async function request(path: string, signal?: AbortSignal, body?: unknown): Promise<Response> {
	return fetch(baseUrl() + path, {
		method: body === undefined ? "GET" : "POST",
		...(body === undefined ? {} : { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
		signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(30_000)]) : AbortSignal.timeout(30_000),
	})
}
export async function videoJobStatus(id: string, signal?: AbortSignal): Promise<VideoJob | null> {
	const response = await request(jobPath(id), signal)
	if (response.status === 404) return null
	if (!response.ok) throw new Error(`Video backend HTTP ${response.status}`)
	return parseJob(await response.json(), id)
}
export async function submitVideo(input: VideoRequest, signal?: AbortSignal): Promise<VideoJob> {
	signal?.throwIfAborted()
	jobPath(input.id)
	const health = await request("/health", signal)
	if (!health.ok) throw new Error(`Video backend unavailable: HTTP ${health.status}`)
	const capabilities = (await health.json()) as {
		models?: Record<string, { model?: string; encoder?: string; ready?: boolean }>
		model?: string
		encoder?: string
		backend?: string
		capabilities?: { api_version?: number }
	}
	const model = input.model ?? "minimax-h3"
	const expected = VIDEO_MODELS[model]
	const actual = capabilities.models?.[model] ?? (model === "minimax-h3" ? capabilities : undefined)
	if (
		!expected ||
		actual?.model !== expected.model ||
		actual.encoder !== expected.encoder ||
		capabilities.backend !== "CUDA ComfyUI" ||
		("ready" in actual && actual.ready === false)
	)
		throw new Error(`Video backend does not match the qualified ${model} CUDA ComfyUI runtime`)
	if (capabilities.capabilities?.api_version !== 3)
		throw new Error("Video backend needs API version 3 before accepting these options; no job submitted")
	if (Buffer.byteLength(JSON.stringify(input)) > MAX_VIDEO_REQUEST_BYTES)
		throw new Error("Video request exceeds the backend's 512 MiB transport limit; use smaller reference files")
	let response: Response
	try {
		response = await request("/jobs", signal, input)
	} catch (error) {
		throw new Error(
			`Video submission ${input.id} may have been accepted. Inspect that job; do not submit a duplicate.`,
			{
				cause: error,
			},
		)
	}
	if (!response.ok) throw new Error(`Video backend HTTP ${response.status}: ${(await response.text()).slice(0, 500)}`)
	return parseJob(await response.json(), input.id)
}
export async function cancelVideo(id: string): Promise<void> {
	const response = await request(jobPath(id) + "/cancel", undefined, {})
	if (!response.ok && response.status !== 404) throw new Error(`Video cancellation HTTP ${response.status}`)
}
export async function waitForVideo(id: string, signal?: AbortSignal): Promise<VideoJob> {
	try {
		for (;;) {
			signal?.throwIfAborted()
			const job = await videoJobStatus(id, signal)
			if (!job) throw new Error(`Video job ${id} not found; do not resubmit automatically`)
			if (!["queued", "running"].includes(job.status)) return job
			await delay(2000, undefined, { signal })
		}
	} catch (error) {
		if (signal?.aborted)
			await cancelVideo(id).catch(() => {
				// Preserve the original interruption; the named backend job remains inspectable.
			})
		throw error
	}
}
