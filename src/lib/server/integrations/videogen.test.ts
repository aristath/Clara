import { afterEach, expect, it, vi } from "vitest"
import { submitVideo, videoJobStatus, cancelVideo, type VideoRequest } from "./videogen"
const input: VideoRequest = {
	id: "stable-id",
	prompt: "A boat",
	width: 1024,
	height: 608,
	steps: 5,
	seed: 42,
	duration_seconds: 4,
	include_audio: true,
}
const health = {
	capabilities: { api_version: 3 },
	model: "minimax_h3_ref2va_pruned-Q4_K_M.gguf",
	encoder: "qwen3vl_32b_minimax_h3-Q4_K_M.gguf",
	backend: "CUDA ComfyUI",
}
afterEach(() => vi.unstubAllGlobals())
it("verifies the backend and passes the stable idempotency key on submission", async () => {
	const fetcher = vi
		.fn<typeof fetch>()
		.mockResolvedValueOnce(Response.json(health))
		.mockResolvedValueOnce(Response.json({ id: input.id, status: "queued" }, { status: 202 }))
	vi.stubGlobal("fetch", fetcher)
	expect(await submitVideo(input)).toMatchObject({ id: input.id, status: "queued" })
	const body = fetcher.mock.calls[1][1]?.body
	if (typeof body !== "string") throw new Error("Expected a JSON request body")
	expect(JSON.parse(body)).toEqual(input)
})
it("refuses an unexpected backend before submission", async () => {
	for (const override of [
		{ backend: "Intel XPU" },
		{ backend: "Vulkan" },
		{ model: "another-model" },
		{ encoder: "another-encoder" },
	]) {
		const fetcher = vi.fn().mockResolvedValue(Response.json({ ...health, ...override }))
		vi.stubGlobal("fetch", fetcher)
		await expect(submitVideo(input)).rejects.toThrow("qualified")
		expect(fetcher).toHaveBeenCalledOnce()
	}
})
it("requires the updated backend for newly exposed reference and sampling options", async () => {
	const fetcher = vi.fn().mockResolvedValue(Response.json({ ...health, capabilities: { api_version: 2 } }))
	vi.stubGlobal("fetch", fetcher)
	await expect(submitVideo({ ...input, reference_images: [] })).rejects.toThrow("no job submitted")
	expect(fetcher).toHaveBeenCalledOnce()
})
it("forwards multiple reference types to the updated backend", async () => {
	const request = {
		...input,
		reference_images: [{ mime: "image/png", base64: "a" }],
		reference_videos: [{ mime: "video/mp4", base64: "b" }],
		reference_audios: [{ mime: "audio/wav", base64: "c" }],
		guidance: 3,
	}
	const fetcher = vi
		.fn<typeof fetch>()
		.mockResolvedValueOnce(Response.json({ ...health, capabilities: { api_version: 3 } }))
		.mockResolvedValueOnce(Response.json({ id: input.id, status: "queued" }))
	vi.stubGlobal("fetch", fetcher)
	await submitVideo(request)
	expect(JSON.parse(fetcher.mock.calls[1][1]?.body as string)).toEqual(request)
})
it("never automatically retries a submission whose response was lost", async () => {
	const fetcher = vi
		.fn()
		.mockResolvedValueOnce(Response.json(health))
		.mockRejectedValueOnce(new Error("connection lost"))
	vi.stubGlobal("fetch", fetcher)
	await expect(submitVideo(input)).rejects.toThrow("may have been accepted")
	expect(fetcher).toHaveBeenCalledTimes(2)
})
it("distinguishes missing jobs and definite busy rejections", async () => {
	vi.stubGlobal(
		"fetch",
		vi
			.fn()
			.mockResolvedValueOnce(Response.json({}, { status: 404 }))
			.mockResolvedValueOnce(Response.json(health))
			.mockResolvedValueOnce(Response.json({ error: "busy" }, { status: 409 })),
	)
	expect(await videoJobStatus("missing")).toBeNull()
	await expect(submitVideo(input)).rejects.toThrow("HTTP 409")
})
it("cancels only the named job and rejects malformed handles", async () => {
	const fetcher = vi.fn().mockResolvedValue(Response.json({ status: "running" }))
	vi.stubGlobal("fetch", fetcher)
	await cancelVideo("stable-id")
	expect(fetcher.mock.calls[0][0]).toBe("http://127.0.0.1:8896/jobs/stable-id/cancel")
	await expect(videoJobStatus("../other")).rejects.toThrow("Invalid")
	expect(fetcher).toHaveBeenCalledOnce()
})

it("requires the requested WAN model, encoder and provisioned runtime before submission", async () => {
	for (const entry of [
		undefined,
		{ model: "wan-remix", encoder: "wrong", ready: true },
		{ model: "wan-remix", encoder: "wan_remix_umt5_bf16_comfy.safetensors", ready: false },
	]) {
		const fetcher = vi.fn().mockResolvedValue(Response.json({ ...health, models: { "wan-remix": entry } }))
		vi.stubGlobal("fetch", fetcher)
		await expect(submitVideo({ ...input, model: "wan-remix", include_audio: false })).rejects.toThrow("qualified")
		expect(fetcher).toHaveBeenCalledOnce()
	}
})

it.each([
	'{"id":"stable-id","status":',
	'{"id":"wrong-id","status":"queued"}',
	'{"id":"stable-id","status":"unexpected"}',
])("keeps an accepted but unreadable receipt uncertain: %s", async (body) => {
	const fetcher = vi
		.fn<typeof fetch>()
		.mockResolvedValueOnce(Response.json(health))
		.mockResolvedValueOnce(new Response(body, { status: 202 }))
	vi.stubGlobal("fetch", fetcher)
	await expect(submitVideo(input)).rejects.toMatchObject({ outcomeUnknown: true })
	expect(fetcher).toHaveBeenCalledTimes(2)
})
it("treats a server failure after POST as uncertain while preserving definite busy rejection", async () => {
	const fetcher = vi
		.fn<typeof fetch>()
		.mockResolvedValueOnce(Response.json(health))
		.mockResolvedValueOnce(new Response("error after acceptance", { status: 500 }))
	vi.stubGlobal("fetch", fetcher)
	await expect(submitVideo(input)).rejects.toMatchObject({ outcomeUnknown: true })
	fetcher.mockResolvedValueOnce(Response.json(health)).mockResolvedValueOnce(new Response("busy", { status: 409 }))
	const rejected = await submitVideo(input).catch((error: unknown) => error)
	expect(rejected).toBeInstanceOf(Error)
	expect((rejected as { outcomeUnknown?: boolean }).outcomeUnknown).not.toBe(true)
})

it("honors the submission guard after health preflight without making a POST", async () => {
	const fetcher = vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json(health))
	vi.stubGlobal("fetch", fetcher)
	const guard = vi.fn(() => {
		throw new DOMException("Cancelled before submission", "AbortError")
	})
	await expect(submitVideo(input, undefined, guard)).rejects.toMatchObject({ name: "AbortError" })
	expect(guard).toHaveBeenCalledOnce()
	expect(fetcher).toHaveBeenCalledOnce()
	expect(fetcher.mock.calls[0][0]).toBe("http://127.0.0.1:8896/health")
})
