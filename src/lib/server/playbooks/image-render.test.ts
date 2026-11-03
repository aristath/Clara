import { afterEach, expect, it, vi } from "vitest"
import { readFile, stat } from "node:fs/promises"
import { resolve } from "node:path"
import { imageSource, renderImage, type ImageRenderRequest } from "./image-render"
import { generateImage, ImageOutcomeUnknownError } from "../integrations/imagegen"
import { getAsset, getAssetPath, saveAssetBuffer } from "../chat/assets"
import { displayGeneratedMedia } from "../display/generated-media"
import { invocationFingerprint } from "../tools/jobs/invocation"
import type { ToolJob } from "../tools/jobs/store"
const state = vi.hoisted(() => ({
	origin: null as ToolJob | null,
	submission: null as { started: boolean; jobId?: string } | null,
	saved: [] as { record: { id: string; provenance: Record<string, unknown> }; shared: boolean }[],
}))
vi.mock("../integrations/subconcious", () => ({ releaseGpuForMedia: () => Promise.resolve() }))
vi.mock("../chat/media-catalog", () => ({ visibleMediaRecords: () => state.saved }))
vi.mock("../core/settings", () => ({ loadSettings: () => Promise.resolve({ toolPermissions: {} }) }))
vi.mock("../tools/permissions", () => ({ assertToolAllowed: vi.fn() }))
vi.mock("../core/app-store", () => ({ getAppHandle: () => ({ listPlaybookRunEvents: () => [] }) }))
vi.mock("../tools/jobs/runtime-store", () => ({
	getToolJobStore: () => ({
		get: () => state.origin,
		readCheckpoint: () => state.submission,
		saveCheckpoint: vi.fn(),
	}),
}))
vi.mock("../integrations/imagegen", async (original) => ({
	...(await original<typeof import("../integrations/imagegen")>()),
	generateImage: vi.fn(),
}))
vi.mock("../display/generated-media", () => ({ displayGeneratedMedia: vi.fn(() => Promise.resolve({ ok: true })) }))
vi.mock("../chat/assets", async (original) => ({
	...(await original<typeof import("../chat/assets")>()),
	saveAssetBuffer: vi.fn(),
	getAsset: vi.fn(),
	getAssetPath: vi.fn(() => null),
	inheritedMediaNsfw: () => true,
}))
vi.mock("node:fs/promises", async (original) => ({
	...(await original<typeof import("node:fs/promises")>()),
	stat: vi.fn().mockResolvedValue({ size: 100, isFile: () => true }),
	readFile: vi
		.fn()
		.mockResolvedValue(
			Buffer.from(
				"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/l1sAAAAASUVORK5CYII=",
				"base64",
			),
		),
}))
const request: ImageRenderRequest = {
	operation: "generate",
	prompt: "Frozen identity. Scene. Style.",
	model: "krea2_moody_v3_fp8.safetensors",
	model_id: "krea",
	adapters: [{ id: "backshots", filename: "krea2_backshots_v1.safetensors", strength: 0.4 }],
	width: 1344,
	height: 768,
	steps: 8,
	guidance: 1,
	seed: -1,
	explicit: false,
	nsfw: false,
	sampler: "euler",
	scheduler: "simple",
	filename: "generated.png",
	alt: "Image",
	parameters: { prompt: "Scene", identities: [{ subject: "Clara", description: "Frozen identity." }] },
}
const job = (args: ImageRenderRequest = request) =>
	({
		id: "render-job",
		name: "image_render",
		callId: "render",
		owner: { runId: "playbook-run", userId: "ari", profile: "chat" },
		args,
	}) as unknown as ToolJob
const setup = () => {
	vi.mocked(generateImage).mockResolvedValue({ buffer: Buffer.from("png"), jobId: "backend-job", seed: 9 })
	vi.mocked(saveAssetBuffer).mockResolvedValue({ id: "saved", url: "/api/assets/saved" } as Awaited<
		ReturnType<typeof saveAssetBuffer>
	>)
}
afterEach(() => {
	vi.clearAllMocks()
	state.submission = null
	state.origin = null
	state.saved = []
})
it.each(["./source.png", "source.png", "../source.png"])("resolves the local source %s", async (path) => {
	expect(await imageSource(path)).toMatchObject({ path: resolve(path), width: 1, height: 1, nsfw: true })
	expect(readFile).toHaveBeenCalledWith(resolve(path))
	expect(generateImage).not.toHaveBeenCalled()
})
it("resolves a visible image asset", async () => {
	vi.mocked(getAssetPath).mockReturnValueOnce("/tmp/owned.png")
	expect(await imageSource("owned")).toMatchObject({ path: "/tmp/owned.png" })
})
it("rejects an oversized source before backend submission", async () => {
	vi.mocked(stat).mockResolvedValueOnce({ size: 33 * 1024 * 1024, isFile: () => true } as Awaited<
		ReturnType<typeof stat>
	>)
	await expect(imageSource("./source.png")).rejects.toThrow("32 MiB")
	expect(generateImage).not.toHaveBeenCalled()
})
it("saves the resolved request under the original native invocation and displays its attachment", async () => {
	setup()
	state.origin = {
		id: "native-job",
		name: "generate_image",
		callId: "native-call",
		args: { prompt: "Scene" },
		owner: { runId: "media-library:request", sessionId: "chat" },
	} as unknown as ToolJob
	expect(await renderImage(job(), new AbortController().signal)).toMatchObject({
		ok: true,
		attachments: [{ assetId: "saved" }],
	})
	expect(vi.mocked(generateImage).mock.calls[0][0].adapters).toEqual(request.adapters)
	expect(vi.mocked(saveAssetBuffer).mock.calls[0][1].provenance).toMatchObject({
		tool: "generate_image",
		invocation_id: "media-library:request:native-call",
		request_sha256: invocationFingerprint({ prompt: "Scene" }),
		job_id: "native-job",
		session_id: "chat",
		parameters: { seed: 9, identities: request.parameters.identities },
	})
	expect(displayGeneratedMedia).toHaveBeenCalledOnce()
})
it("passes exactly one edit source to the backend", async () => {
	setup()
	await renderImage(job({ ...request, operation: "edit", input_path: "./source.png" }), new AbortController().signal)
	expect(Buffer.isBuffer(vi.mocked(generateImage).mock.calls[0][0].sourceImage)).toBe(true)
})
it("preserves an uncertain backend outcome without storing or repeating it", async () => {
	vi.mocked(generateImage).mockRejectedValueOnce(new ImageOutcomeUnknownError("Inspect existing job", "known"))
	expect(await renderImage(job(), new AbortController().signal)).toMatchObject({
		ok: false,
		data: { outcomeUnknown: true, image_job_id: "known" },
	})
	expect(generateImage).toHaveBeenCalledOnce()
	expect(saveAssetBuffer).not.toHaveBeenCalled()
})
it("retains the completed backend job when storage fails", async () => {
	setup()
	vi.mocked(saveAssetBuffer).mockRejectedValueOnce(new Error("Disk full"))
	expect(await renderImage(job(), new AbortController().signal)).toMatchObject({
		ok: false,
		data: { outcomeUnknown: true, image_job_id: "backend-job", backend_status: "completed" },
	})
	expect(generateImage).toHaveBeenCalledOnce()
	expect(displayGeneratedMedia).not.toHaveBeenCalled()
})
it("keeps saved media successful if the phone is offline", async () => {
	setup()
	vi.mocked(displayGeneratedMedia).mockResolvedValueOnce({ ok: false, error: "Offline" })
	expect(await renderImage(job(), new AbortController().signal)).toMatchObject({
		ok: true,
		attachments: [{ assetId: "saved" }],
		data: { display: { ok: false } },
	})
	expect(generateImage).toHaveBeenCalledOnce()
})

it("recovers an already saved image without regenerating or reading its old source", async () => {
	const args = { ...request, operation: "edit" as const, input_path: "/deleted.png" }
	state.saved = [
		{
			shared: false,
			record: {
				id: "saved",
				provenance: {
					render_job_id: "render-job",
					render_request_sha256: invocationFingerprint(args),
					backend_job_id: "original-backend",
				},
			},
		},
	]
	vi.mocked(getAsset).mockReturnValueOnce({ id: "saved", url: "/api/assets/saved" } as NonNullable<
		ReturnType<typeof getAsset>
	>)
	expect(await renderImage(job(args), new AbortController().signal)).toMatchObject({
		ok: true,
		attachments: [{ assetId: "saved" }],
	})
	expect(generateImage).not.toHaveBeenCalled()
	expect(readFile).not.toHaveBeenCalled()
	expect(saveAssetBuffer).not.toHaveBeenCalled()
})

it("resumes an accepted edit without rereading its source image", async () => {
	setup()
	state.submission = { started: true, jobId: "backend-job" }
	await expect(
		renderImage(
			job({ ...request, operation: "edit", input_path: "removed-source.png" }),
			new AbortController().signal,
		),
	).resolves.toMatchObject({ ok: true })
	expect(readFile).not.toHaveBeenCalled()
	expect(vi.mocked(generateImage).mock.calls[0][1]?.submission?.get()).toEqual(state.submission)
})
