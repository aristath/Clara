import { RuntimeShutdownError } from "../core/shutdown"
import { afterEach, describe, expect, it, vi } from "vitest"
import { generateImage, type ImageSubmission } from "./imagegen"

const png = Buffer.from(
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/l1sAAAAASUVORK5CYII=",
	"base64",
)
const input = {
	model: "qwen-image-2.1-UC-int8_convrot.safetensors",
	prompt: "a teapot",
	width: 1,
	height: 1,
	steps: 25,
	guidance: 3,
	seed: 42,
}
const capabilities = {
	model: { name: "qwen-image-2.1-UC-int8_convrot.safetensors" },
	backend: "CUDA ComfyUI",
	runtime: {
		container_image_id: "29d8f9e66e0a553947b81a2656f8c8c3c673e75ac61463af62838a65cbf93db2",
		pipeline: "int8-convrot-cuda",
		device: "NVIDIA RTX 3090 CUDA",
	},
}
const completed = {
	id: "job_1",
	status: "completed",
	result: { output_format: "png", images: [{ b64_json: png.toString("base64") }] },
}
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status })
afterEach(() => {
	vi.unstubAllGlobals()
	vi.unstubAllEnvs()
})

describe("Qwen image job client", () => {
	it("selects a Krea capability without falling back and forwards resolved adapters and effective seed", async () => {
		const krea = {
			model: { name: "krea2_moody_v3_fp8.safetensors" },
			backend: "CUDA ComfyUI",
			runtime: { pipeline: "krea2-cuda", device: "NVIDIA RTX 3090 CUDA" },
		}
		const fetch = vi
			.fn<typeof globalThis.fetch>()
			.mockResolvedValueOnce(json({ ...capabilities, models: [capabilities, krea] }))
			.mockResolvedValueOnce(json({ id: "job_1" }))
			.mockResolvedValueOnce(json({ ...completed, result: { ...completed.result, seed: 1234 } }))
		vi.stubGlobal("fetch", fetch)
		const style = { id: "retroanime", filename: "krea2_retroanime.safetensors", strength: 0.7 }
		const result = await generateImage({
			...input,
			model: krea.model.name,
			style,
			reidStrength: 0.8,
			explicit: true,
		})
		expect(result).toMatchObject({ model: krea.model.name, seed: 1234 })
		expect(JSON.parse(fetch.mock.calls[1][1]?.body as string)).toMatchObject({
			model: krea.model.name,
			explicit: true,
			style,
			reid_strength: 0.8,
			prompt: input.prompt,
			negative_prompt: "",
		})
	})
	it("does not silently replace an unavailable Krea model with Qwen", async () => {
		const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(json(capabilities))
		vi.stubGlobal("fetch", fetch)
		await expect(generateImage({ ...input, model: "krea2_moody_v3_fp8.safetensors" })).rejects.toThrow(
			"model mismatch",
		)
		expect(fetch).toHaveBeenCalledOnce()
	})
	it("submits one image edit job, polls the queue, and decodes the PNG", async () => {
		const fetch = vi
			.fn<typeof globalThis.fetch>()
			.mockResolvedValueOnce(json(capabilities))
			.mockResolvedValueOnce(json({ id: "job_1" }, 202))
			.mockResolvedValueOnce(json({ status: "queued" }))
			.mockResolvedValueOnce(json({ status: "generating" }))
			.mockResolvedValueOnce(json(completed))
		vi.stubGlobal("fetch", fetch)
		const result = await generateImage({ ...input, sourceImage: png }, { pollMs: 1 })
		expect(result).toEqual({
			buffer: png,
			jobId: "job_1",
			prompt: "a teapot",
			model: capabilities.model.name,
			backend: capabilities.backend,
		})
		const request = JSON.parse(fetch.mock.calls[1][1]?.body as string) as Record<string, unknown>
		expect(request).toMatchObject({
			ref_images: [png.toString("base64")],
			batch_count: 1,
			strength: 1,
			sample_params: { sample_method: "euler", sample_steps: 25, guidance: { txt_cfg: 3 } },
		})
		expect(request.init_image).toBeUndefined()
		expect(fetch.mock.calls.filter(([, init]) => init?.method === "POST")).toHaveLength(1)
	})
	it("refuses a different model before submission", async () => {
		const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(json({ model: { name: "sd3.5" } }))
		vi.stubGlobal("fetch", fetch)
		await expect(generateImage(input)).rejects.toThrow("model mismatch")
		expect(fetch).toHaveBeenCalledTimes(1)
	})
	it("refuses the INT8 weights served by an unqualified runtime before submission", async () => {
		for (const override of [
			{ backend: "Intel OmniXPU ComfyUI" },
			{ backend: "stock ComfyUI" },
			{ runtime: { ...capabilities.runtime, pipeline: "int8-convrot-v1" } },
			{ runtime: { ...capabilities.runtime, container_image_id: "other" } },
			{ runtime: { ...capabilities.runtime, device: "Intel Arc Pro B60" } },
			{ runtime: undefined },
		]) {
			const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(json({ ...capabilities, ...override }))
			vi.stubGlobal("fetch", fetch)
			await expect(generateImage(input)).rejects.toThrow("runtime mismatch")
			expect(fetch).toHaveBeenCalledOnce()
		}
	})
	it("forwards one source image and native transparency and sampler settings", async () => {
		const fetch = vi
			.fn<typeof globalThis.fetch>()
			.mockResolvedValueOnce(json({ ...capabilities, samplers: ["heun"], schedulers: ["karras"] }))
			.mockResolvedValueOnce(json({ id: "job_1" }))
			.mockResolvedValueOnce(json(completed))
		vi.stubGlobal("fetch", fetch)
		const result = await generateImage({
			...input,
			sourceImage: png,
			transparentBackground: true,
			sampler: "heun",
			scheduler: "karras",
		})
		const request = JSON.parse(fetch.mock.calls[1][1]?.body as string) as Record<string, unknown>
		expect(request.ref_images).toEqual([png.toString("base64")])
		expect(request.prompt).toContain("RGBA image with transparency")
		expect(result.prompt).toBe(request.prompt)
		expect(request.sample_params).toMatchObject({ sample_method: "heun", scheduler: "karras" })
	})
	it("rejects unsupported options and live dimension limits before accepting a job", async () => {
		for (const change of [{ sampler: "missing" }, { scheduler: "missing" }, { width: 64 }]) {
			const fetch = vi
				.fn<typeof globalThis.fetch>()
				.mockResolvedValue(
					json({ ...capabilities, samplers: ["euler"], schedulers: ["simple"], limits: { max_width: 32 } }),
				)
			vi.stubGlobal("fetch", fetch)
			await expect(generateImage({ ...input, ...change })).rejects.toThrow()
			expect(fetch).toHaveBeenCalledOnce()
		}
	})
	it("waits through definite no-submission busy rejections and submits one accepted image job", async () => {
		const fetch = vi
			.fn<typeof globalThis.fetch>()
			.mockResolvedValueOnce(json(capabilities))
			.mockResolvedValueOnce(json({ detail: "B60 is busy; no job was submitted" }, 409))
			.mockResolvedValueOnce(json({ id: "job_1", status: "queued" }))
			.mockResolvedValueOnce(json(completed))
		vi.stubGlobal("fetch", fetch)
		const result = await generateImage(input, { admissionRetryMs: 1 })
		expect(result.jobId).toBe("job_1")
		expect(fetch).toHaveBeenCalledTimes(4)
	})
	it("rejects malformed result bytes and unexpected dimensions", async () => {
		for (const result of [
			{ ...completed, result: { output_format: "png", images: [{ b64_json: "YWJj" }] } },
			completed,
		]) {
			vi.stubGlobal(
				"fetch",
				vi
					.fn<typeof globalThis.fetch>()
					.mockResolvedValueOnce(json(capabilities))
					.mockResolvedValueOnce(json({ id: "job_1" }))
					.mockResolvedValueOnce(json(result)),
			)
			await expect(generateImage({ ...input, width: 32 })).rejects.toThrow(
				"invalid image bytes or unexpected dimensions",
			)
		}
	})
	it("surfaces job failure without retry or cancellation", async () => {
		const fetch = vi
			.fn<typeof globalThis.fetch>()
			.mockResolvedValueOnce(json(capabilities))
			.mockResolvedValueOnce(json({ id: "job_1" }))
			.mockResolvedValueOnce(json({ status: "failed", error: { message: "out of memory" } }))
		vi.stubGlobal("fetch", fetch)
		await expect(generateImage(input)).rejects.toThrow("out of memory")
		expect(fetch).toHaveBeenCalledTimes(3)
	})
	it("cancels a queued job on chat abort using an independent signal", async () => {
		const controller = new AbortController()
		const fetch = vi
			.fn<typeof globalThis.fetch>()
			.mockResolvedValueOnce(json(capabilities))
			.mockResolvedValueOnce(json({ id: "job_1" }))
			.mockImplementationOnce(() => {
				controller.abort()
				return Promise.resolve(json({ status: "queued" }))
			})
			.mockResolvedValueOnce(json({ status: "cancelled" }))
		vi.stubGlobal("fetch", fetch)
		await expect(generateImage(input, { signal: controller.signal, pollMs: 1 })).rejects.toThrow(
			"queued job was cancelled",
		)
		expect(fetch.mock.calls[3][0]).toMatch(/job_1\/cancel$/)
		expect(fetch.mock.calls[3][1]?.signal?.aborted).toBe(false)
	})
	it("reports a running job on timeout without claiming it stopped", async () => {
		const fetch = vi
			.fn<typeof globalThis.fetch>()
			.mockResolvedValueOnce(json(capabilities))
			.mockResolvedValueOnce(json({ id: "job_1" }))
			.mockResolvedValueOnce(json({ status: "generating" }))
			.mockResolvedValueOnce(json({ error: "cannot interrupt" }, 409))
		vi.stubGlobal("fetch", fetch)
		await expect(generateImage(input, { timeoutMs: 50, pollMs: 100 })).rejects.toThrow(
			"may finish in the background",
		)
		expect(fetch.mock.calls.filter(([, init]) => init?.method === "POST")).toHaveLength(2)
	})
	it("does not retry an ambiguous submission or a full queue", async () => {
		for (const response of [
			Promise.reject(new Error("connection lost")),
			Promise.resolve(json({ error: "job queue is full" }, 429)),
		]) {
			const fetch = vi
				.fn<typeof globalThis.fetch>()
				.mockResolvedValueOnce(json(capabilities))
				.mockImplementationOnce(() => response)
			vi.stubGlobal("fetch", fetch)
			await expect(generateImage(input)).rejects.toThrow(/connection lost|HTTP 429/)
			expect(fetch).toHaveBeenCalledTimes(2)
		}
	})
	it("does no work for a pre-cancelled call", async () => {
		const fetch = vi.fn<typeof globalThis.fetch>()
		vi.stubGlobal("fetch", fetch)
		await expect(generateImage(input, { signal: AbortSignal.abort() })).rejects.toThrow()
		expect(fetch).not.toHaveBeenCalled()
	})
})

it("records submission before POST and the accepted job before polling", async () => {
	let state: ImageSubmission | null = null
	const writes: ImageSubmission[] = []
	const fetch = vi.fn<typeof globalThis.fetch>().mockImplementation((url, init) => {
		if ((url instanceof Request ? url.url : url.toString()).endsWith("/capabilities"))
			return Promise.resolve(json(capabilities))
		if (init?.method === "POST") {
			expect(state).toEqual({ started: true })
			return Promise.resolve(json({ id: "job_1" }))
		}
		expect(state).toEqual({ started: true, jobId: "job_1" })
		return Promise.resolve(json(completed))
	})
	vi.stubGlobal("fetch", fetch)
	await generateImage(input, {
		submission: {
			get: () => state,
			set: (value) => {
				state = value
				writes.push(value)
			},
		},
	})
	expect(writes).toEqual([{ started: true }, { started: true, jobId: "job_1" }])
})
it("resumes an accepted image job without another POST", async () => {
	const fetch = vi
		.fn<typeof globalThis.fetch>()
		.mockResolvedValueOnce(json(capabilities))
		.mockResolvedValueOnce(json(completed))
	vi.stubGlobal("fetch", fetch)
	const set = vi.fn<(value: ImageSubmission) => void>()
	expect(
		(await generateImage(input, { submission: { get: () => ({ started: true, jobId: "job_1" }), set } })).jobId,
	).toBe("job_1")
	expect(fetch.mock.calls.every(([, init]) => init?.method !== "POST")).toBe(true)
	expect(set).not.toHaveBeenCalled()
})
it("preserves an interrupted submission without an ID instead of sending it twice", async () => {
	const fetch = vi.fn()
	vi.stubGlobal("fetch", fetch)
	await expect(
		generateImage(input, { submission: { get: () => ({ started: true }), set: vi.fn() } }),
	).rejects.toThrow("Submission may have been accepted")
	expect(fetch).not.toHaveBeenCalled()
})
it("clears the submission marker after a definite admission rejection", async () => {
	const fetch = vi
		.fn<typeof globalThis.fetch>()
		.mockResolvedValueOnce(json(capabilities))
		.mockResolvedValueOnce(json({ error: "bad dimensions" }, 422))
	vi.stubGlobal("fetch", fetch)
	const set = vi.fn<(value: ImageSubmission) => void>()
	await expect(generateImage(input, { submission: { get: () => null, set } })).rejects.toThrow("422")
	expect(set.mock.calls.map(([value]) => value)).toEqual([{ started: true }, { started: false }])
})

it("leaves an accepted backend job intact during service shutdown", async () => {
	const abort = new AbortController()
	const fetch = vi
		.fn<typeof globalThis.fetch>()
		.mockResolvedValueOnce(json(capabilities))
		.mockResolvedValueOnce(json({ id: "job_1" }))
		.mockImplementationOnce(() => {
			const shutdown = new RuntimeShutdownError()
			abort.abort(shutdown)
			throw shutdown
		})
	vi.stubGlobal("fetch", fetch)
	const set = vi.fn<(value: ImageSubmission) => void>()
	await expect(
		generateImage(input, { signal: abort.signal, submission: { get: () => null, set } }),
	).rejects.toBeInstanceOf(RuntimeShutdownError)
	expect(set).toHaveBeenLastCalledWith({ started: true, jobId: "job_1" })
	expect(
		fetch.mock.calls.some(([url]) => (url instanceof Request ? url.url : url.toString()).includes("/cancel")),
	).toBe(false)
})

it("preserves a damaged submission marker instead of treating it as unsubmitted", async () => {
	const fetch = vi.fn()
	vi.stubGlobal("fetch", fetch)
	await expect(
		generateImage(input, { submission: { get: () => ({}) as ImageSubmission, set: vi.fn() } }),
	).rejects.toThrow("checkpoint is damaged")
	expect(fetch).not.toHaveBeenCalled()
})
