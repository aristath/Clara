import { RuntimeShutdownError } from "../core/shutdown"
import runtime from "../core/runtime-config.ts"
import { setTimeout as delay } from "node:timers/promises"
import { readImageDimensions } from "../chat/assets"
import { QWEN_IMAGE_MODEL, IMAGE_RUNTIME_ID } from "./image-config"

export interface ImageGenerationInput {
	prompt: string
	model: string
	explicit?: boolean
	style?: { id: string; filename: string; strength: number }
	reidStrength?: number
	negativePrompt?: string
	width: number
	height: number
	steps: number
	guidance: number
	seed: number
	sourceImage?: Buffer
	transparentBackground?: boolean
	sampler?: string
	scheduler?: string
}

export interface ImageSubmission {
	started: boolean
	jobId?: string
}

const MAX_IMAGE_REQUEST_BYTES = 512 * 1024 * 1024

interface Job {
	id: string
	status: string
	error?: { message?: string } | null
	result?: { output_format?: string; images?: { b64_json?: string }[]; seed?: number } | null
}

class ImageAdmissionBusyError extends Error {}
export class ImageOutcomeUnknownError extends Error {
	constructor(
		message: string,
		readonly jobId?: string,
	) {
		super(message)
	}
}

/** Use the router-managed CUDA service; never repeat an accepted submission. */
export async function generateImage(
	input: ImageGenerationInput,
	options: {
		signal?: AbortSignal
		timeoutMs?: number
		pollMs?: number
		admissionRetryMs?: number
		submission?: { get: () => ImageSubmission | null; set: (value: ImageSubmission) => void }
	} = {},
): Promise<{ buffer: Buffer; jobId: string; prompt?: string; model?: string; backend?: string; seed?: number }> {
	const baseUrl = runtime.services.imageBaseUrl.replace(/\/$/, "")
	const timeoutMs = options.timeoutMs ?? runtime.media.imageTimeoutMs
	if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 3_600_000) {
		throw new Error("IMAGEGEN_TIMEOUT_MS must be an integer from 1 to 3600000")
	}
	const deadline = AbortSignal.timeout(timeoutMs)
	const signal = options.signal ? AbortSignal.any([options.signal, deadline]) : deadline
	const previous = options.submission?.get()
	if (previous && typeof previous.started !== "boolean")
		throw new ImageOutcomeUnknownError(
			"Image submission checkpoint is damaged; repair this job before submitting again",
		)
	let jobId = previous?.jobId
	let terminal = false
	let submissionStarted = previous?.started ?? false

	const request = async <T>(path: string, init?: RequestInit): Promise<T> => {
		const response = await fetch(`${baseUrl}${path}`, {
			...init,
			signal: AbortSignal.any([signal, AbortSignal.timeout(30_000)]),
		})
		if (!response.ok) {
			const details = (await response.text()).slice(0, 500)
			// A definite busy rejection did not accept a job. Keep it distinct from
			// a lost submission response, which must never trigger a duplicate.
			if (path === "/sdcpp/v1/img_gen" && [400, 409, 413, 415, 422, 429].includes(response.status)) {
				submissionStarted = false
				options.submission?.set({ started: false })
			}
			if (path === "/sdcpp/v1/img_gen" && response.status === 409 && details.includes("no job was submitted"))
				throw new ImageAdmissionBusyError(details)
			throw new Error(`Image backend HTTP ${response.status}: ${details}`)
		}
		return (await response.json()) as T
	}

	try {
		signal.throwIfAborted()
		if (submissionStarted && !jobId)
			throw new ImageOutcomeUnknownError(
				"Image submission was interrupted before its job ID was recorded; inspect the backend before submitting again",
			)
		interface Capabilities {
			model?: { name?: string }
			backend?: string
			runtime?: { container_image_id?: string; pipeline?: string; device?: string }
			features?: { ref_images?: boolean }
			samplers?: string[]
			schedulers?: string[]
			limits?: { min_width?: number; max_width?: number; min_height?: number; max_height?: number }
		}
		const catalog = await request<Capabilities & { models?: Capabilities[] }>("/sdcpp/v1/capabilities")
		const expectedModel = input.model
		const capabilities = catalog.models?.find((value) => value.model?.name === expectedModel) ?? catalog
		if (capabilities.model?.name !== expectedModel) {
			throw new Error(
				`Image backend model mismatch: expected ${expectedModel}, received ${capabilities.model?.name ?? "unknown"}`,
			)
		}
		if (
			expectedModel === QWEN_IMAGE_MODEL &&
			(capabilities.backend !== "CUDA ComfyUI" ||
				capabilities.runtime?.container_image_id !== IMAGE_RUNTIME_ID ||
				capabilities.runtime?.pipeline !== "int8-convrot-cuda" ||
				capabilities.runtime?.device !== "NVIDIA RTX 3090 CUDA")
		) {
			throw new Error("Image backend runtime mismatch: expected the RTX 3090 CUDA INT8 ComfyUI pipeline")
		}
		if (
			expectedModel !== QWEN_IMAGE_MODEL &&
			(capabilities.backend !== "CUDA ComfyUI" ||
				capabilities.runtime?.pipeline !== "krea2-cuda" ||
				capabilities.runtime?.device !== "NVIDIA RTX 3090 CUDA")
		)
			throw new Error("Image backend runtime mismatch: expected the RTX 3090 Krea CUDA pipeline")
		if (input.sourceImage && capabilities.features?.ref_images === false)
			throw new Error("Image backend does not support image editing")
		if (input.sampler && !capabilities.samplers?.includes(input.sampler))
			throw new Error("Unsupported image sampler")
		if (input.scheduler && !capabilities.schedulers?.includes(input.scheduler))
			throw new Error("Unsupported image scheduler")
		for (const dimension of ["width", "height"] as const) {
			const min = capabilities.limits?.[`min_${dimension}`]
			const max = capabilities.limits?.[`max_${dimension}`]
			if ((min !== undefined && input[dimension] < min) || (max !== undefined && input[dimension] > max))
				throw new Error(`${dimension} is outside the image backend's supported range`)
		}
		const prompt =
			input.transparentBackground === undefined || expectedModel !== QWEN_IMAGE_MODEL
				? input.prompt
				: `${input.transparentBackground ? "This is an RGBA image with transparency. The image has alpha channel and the background is transparent." : "This is an RGB image with an opaque background."}\n\n${input.prompt}`
		const body = JSON.stringify({
			model: expectedModel,
			explicit: input.explicit ?? false,
			...(input.style ? { style: input.style } : {}),
			...(input.reidStrength === undefined ? {} : { reid_strength: input.reidStrength }),
			prompt,
			negative_prompt: input.negativePrompt ?? "",
			width: input.width,
			height: input.height,
			seed: input.seed,
			batch_count: 1,
			output_format: "png",
			ref_images: input.sourceImage ? [input.sourceImage.toString("base64")] : [],
			strength: 1,
			sample_params: {
				sample_method: input.sampler ?? "euler",
				...(input.scheduler ? { scheduler: input.scheduler } : {}),
				sample_steps: input.steps,
				guidance: { txt_cfg: input.guidance },
			},
			vae_tiling_params: { enabled: true },
		})
		if (Buffer.byteLength(body) > MAX_IMAGE_REQUEST_BYTES)
			throw new Error("Image request exceeds the gateway's 512 MiB transport limit")
		if (!jobId) {
			let submitted: Job
			for (let retry = 0; ; retry++) {
				signal.throwIfAborted()
				options.submission?.set({ started: true })
				submissionStarted = true
				try {
					submitted = await request<Job>("/sdcpp/v1/img_gen", {
						method: "POST",
						headers: { "content-type": "application/json" },
						body,
					})
					break
				} catch (error) {
					if (!(error instanceof ImageAdmissionBusyError)) throw error
					await delay(
						Math.min(2000, (options.admissionRetryMs ?? 250) * 2 ** Math.min(retry, 3)),
						undefined,
						{
							signal,
						},
					)
				}
			}
			if (typeof submitted.id !== "string" || !/^[A-Za-z0-9_-]+$/.test(submitted.id)) {
				throw new Error("Image backend returned no valid job ID; submission will not be retried")
			}
			jobId = submitted.id
			options.submission?.set({ started: true, jobId })
		}
		for (;;) {
			const job = await request<Job>(`/sdcpp/v1/jobs/${jobId}`)
			if (job.status === "completed") {
				terminal = true
				const encoded = job.result?.images?.[0]?.b64_json
				if (
					job.result?.output_format !== "png" ||
					typeof encoded !== "string" ||
					encoded.length > Math.ceil((input.width * input.height * 4 + 1024 * 1024) / 3) * 4 ||
					!/^[A-Za-z0-9+/]+={0,2}$/.test(encoded)
				) {
					throw new Error("Image backend returned an invalid PNG result")
				}
				const buffer = Buffer.from(encoded, "base64")
				const dims = readImageDimensions(buffer, "image/png")
				if (
					!buffer.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])) ||
					dims.width !== input.width ||
					dims.height !== input.height
				) {
					throw new Error("Image backend returned invalid image bytes or unexpected dimensions")
				}
				return {
					buffer,
					jobId,
					prompt,
					model: capabilities.model?.name,
					backend: capabilities.backend,
					...(typeof job.result.seed === "number" ? { seed: job.result.seed } : {}),
				}
			}
			if (job.status === "failed" || job.status === "cancelled") {
				terminal = true
				throw new Error(`Image job ${jobId} ${job.status}: ${job.error?.message ?? "no details"}`)
			}
			if (job.status !== "queued" && job.status !== "generating")
				throw new Error(`Unexpected image job status: ${job.status}`)
			await delay(options.pollMs ?? 2_000, undefined, { signal })
		}
	} catch (error) {
		if (signal.reason instanceof RuntimeShutdownError) throw signal.reason
		const message = error instanceof Error ? error.message : String(error)
		if (!jobId) {
			if (submissionStarted)
				throw new ImageOutcomeUnknownError(
					`${message}. Submission may have been accepted; do not submit a duplicate automatically.`,
				)
			throw error
		}
		if (terminal) throw error
		let cleanup = "Cancellation could not be confirmed; the job may still run."
		try {
			const response = await fetch(`${baseUrl}/sdcpp/v1/jobs/${jobId}/cancel`, {
				method: "POST",
				signal: AbortSignal.timeout(5_000),
			})
			if (response.ok) {
				const job = (await response.json()) as Job
				cleanup =
					job.status === "cancelled"
						? "The queued job was cancelled."
						: `The job is ${job.status}; it was not resubmitted.`
			} else if (response.status === 409)
				cleanup = "Generation is already running and cannot be interrupted; it may finish in the background."
		} catch {
			/* Preserve the original failure and job identity. */
		}
		if (cleanup === "The queued job was cancelled.")
			throw new Error(`Image job ${jobId}: ${message}. ${cleanup}`, { cause: error })
		throw new ImageOutcomeUnknownError(
			`Image job ${jobId}: ${message}. ${cleanup} Do not submit a duplicate automatically.`,
			jobId,
		)
	}
}
