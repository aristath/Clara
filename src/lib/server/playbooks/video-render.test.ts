import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { completeVideo, renderVideo, videoOrigin } from "./video-render"
import type { ToolJob } from "../tools/jobs/store"
import { execFileSync } from "node:child_process"
import { mkdtempSync, rmSync, readFileSync } from "node:fs"
import { submitVideo, videoJobStatus, type VideoRequest } from "../integrations/videogen"
import { saveAssetFile, getAsset } from "../chat/assets"
import { JobStorageError } from "../tools/jobs/records"
import { resolve } from "node:path"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { displayGeneratedMedia } from "../display/generated-media"

vi.mock("../display/generated-media", () => ({
	displayGeneratedMedia: vi.fn(() => Promise.resolve({ ok: true })),
}))

vi.mock("../integrations/videogen", async (original) => ({
	...(await original<typeof import("../integrations/videogen")>()),
	submitVideo: vi.fn(),
	videoJobStatus: vi.fn(),
}))
vi.mock("../chat/assets", async (original) => ({
	...(await original<typeof import("../chat/assets")>()),
	saveAssetFile: vi.fn(),
	getAsset: vi.fn(),
}))
const state = vi.hoisted(() => ({
	checkpoint: null as { input: VideoRequest } | { accepted: true } | null,
	interruptAfterFreeze: false,
	cancelRequested: false,
	origin: null as ToolJob | null,
	saved: [] as { shared: boolean; record: { id: string; mimeType: string; provenance: Record<string, unknown> } }[],
}))
vi.mock("../integrations/subconcious", () => ({ releaseGpuForMedia: () => Promise.resolve() }))
vi.mock("../tools/permissions", () => ({ assertToolAllowed: vi.fn() }))
vi.mock("../core/settings", () => ({ loadSettings: () => Promise.resolve({}) }))
vi.mock("../core/app-store", () => ({
	getAppHandle: () => ({
		listPlaybookRunEvents: () =>
			state.origin ? [{ eventType: "tool_origin", payload: { jobId: state.origin.id } }] : [],
	}),
}))
vi.mock("../tools/jobs/runtime-store", () => ({
	getToolJobStore: () => ({
		get: () => state.origin,
		readCheckpoint: () => state.checkpoint,
		getMetadata: () => ({ cancelRequested: state.cancelRequested }),
		saveCheckpoint: (_id: string, writes: Record<string, { input: VideoRequest } | { accepted: true }>) => {
			state.checkpoint = writes["video-submission.json"]
			if (state.interruptAfterFreeze && "input" in state.checkpoint) {
				state.interruptAfterFreeze = false
				throw new JobStorageError("Interrupted after freezing request")
			}
		},
	}),
}))
vi.mock("../chat/media-catalog", () => ({
	visibleMediaRecords: () => state.saved,
	visibleMediaRecord: () => null,
	mediaCatalog: () => ({ update: vi.fn() }),
}))
const signal = new AbortController().signal
const script = resolve("data/playbooks/generate-clara-video/files.mjs")
function shell<T = Record<string, unknown>>(operation: string, inputs: Record<string, unknown>, cwd: string): T {
	return JSON.parse(
		execFileSync(process.execPath, [script], {
			cwd,
			env: {
				...process.env,
				OPERATION: operation,
				...Object.fromEntries(
					Object.entries(inputs).map(([k, v]) => [k, typeof v === "string" ? v : JSON.stringify(v)]),
				),
			},
			encoding: "utf8",
			stdio: ["ignore", "pipe", "pipe"],
		}),
	) as T
}
async function execute(args: Record<string, unknown>, ctx: { parentJobId?: string; signal?: AbortSignal } = {}) {
	const cwd = mkdtempSync(join(tmpdir(), "video-workflow-"))
	try {
		const request = shell<{ model: string; entities: string[] }>("prepare", args, cwd)
		const visual =
			request.model === "wan-remix" ||
			[args.reference_images, args.reference_videos].some((v) => Array.isArray(v) && v.length)
		const identities = visual
			? []
			: request.entities.map(
					(subject: string) =>
						JSON.parse(
							execFileSync(process.execPath, [resolve("data/playbooks/visual-identity/identity.mjs")], {
								env: { ...process.env, subject },
								encoding: "utf8",
							}),
						) as unknown,
				)
		const composed = shell("compose", { REQUEST: request, IDENTITIES: identities }, cwd)
		return renderVideo(
			{
				id: ctx.parentJobId ?? "render",
				callId: "render",
				name: "video_render",
				args: composed,
				owner: { runId: "run", userId: "ari" },
			} as unknown as ToolJob,
			ctx.signal ?? signal,
		)
	} finally {
		rmSync(cwd, { recursive: true, force: true })
	}
}

it("persists the effective backend prompt and settings for both video and preview", async () => {
	const folder = await mkdtemp(join(tmpdir(), "clara-video-provenance-"))
	try {
		await writeFile(join(folder, "prompt.txt"), "Use reference 1.\n\nClara waves.\n")
		await writeFile(join(folder, "settings.json"), JSON.stringify({ prompt: "Clara waves.", seed: 42 }))
		vi.mocked(saveAssetFile).mockResolvedValue({ id: "video", url: "/api/assets/video" } as Awaited<
			ReturnType<typeof saveAssetFile>
		>)
		await completeVideo(
			{
				id: "backend-job",
				status: "succeeded",
				result: {
					video_path: join(folder, "video.mp4"),
					thumbnail_path: join(folder, "frame.png"),
					report_path: join(folder, "report.json"),
					width: 1024,
					height: 608,
					duration_seconds: 4,
				},
			},
			{ tool: "generate_video", job_id: "clara-job", session_id: "chat", prompt: "Clara waves." },
		)
		for (const [, , , provenance] of vi.mocked(saveAssetFile).mock.calls)
			expect(provenance).toEqual({
				tool: "generate_video",
				job_id: "clara-job",
				session_id: "chat",
				backend_job_id: "backend-job",
				prompt: "Use reference 1.\n\nClara waves.",
				parameters: { prompt: "Clara waves.", seed: 42 },
			})
		expect(saveAssetFile).toHaveBeenCalledTimes(2)
	} finally {
		await rm(folder, { recursive: true, force: true })
	}
})
beforeEach(() => {
	state.checkpoint = null
	state.interruptAfterFreeze = false
	state.cancelRequested = false
	state.origin = null
	state.saved = []
	vi.mocked(videoJobStatus).mockResolvedValue(null)
	vi.mocked(submitVideo).mockImplementation((input, _signal, beforeSubmit) => {
		beforeSubmit?.()
		return Promise.resolve({ id: input.id, status: "queued" })
	})
})
afterEach(() => vi.resetAllMocks())

it("snapshots Clara's shared text identity while leaving expression and setting to the caller", async () => {
	const signal = new AbortController().signal
	const result = await execute(
		{ model: "minimax-h3", prompt: "Smiling, she waves beneath an olive tree.", seed: 42 },
		{ parentJobId: "stable-job", signal },
	)
	const [input, forwarded] = vi.mocked(submitVideo).mock.calls[0]
	expect(input).toMatchObject({
		id: "stable-job",
		width: 576,
		height: 320,
		duration_seconds: 4,
		steps: 5,
		seed: 42,
		include_audio: true,
		provenance: {
			identities: [
				{
					subject: "Clara",
					description: expect.any(String) as unknown,
					recipe_sha256: expect.any(String) as unknown,
				},
			],
		},
	})
	expect(input.prompt).toContain("Smiling, she waves beneath an olive tree.")
	expect(input.reference).toBeUndefined()
	expect(input.prompt).toContain("35-year-old")
	expect(input.prompt).toContain("textured tousled bob")
	expect(input.prompt).not.toContain("open book")
	expect(forwarded).toBe(signal)
	expect(result).toMatchObject({ ok: true, data: { video_job_id: "stable-job" } })
})
it("reconnects to an accepted job without reopening references or resubmitting", async () => {
	state.checkpoint = { accepted: true }
	vi.mocked(videoJobStatus).mockResolvedValue({ id: "stable-job", status: "running" })
	await renderVideo(
		{
			id: "stable-job",
			args: { prompt: "scene", reference_images: ["/missing/reference.jpg"] },
			owner: { userId: "ari" },
		} as unknown as ToolJob,
		signal,
	)
	expect(submitVideo).not.toHaveBeenCalled()
})
it("supports a generic text-only clip without adding Clara's appearance or style", async () => {
	await execute(
		{
			model: "minimax-h3",
			prompt: "A paper boat drifts across a puddle.",
			entities: [],
			width: 608,
			height: 1024,
			duration_seconds: 1,
		},
		{ parentJobId: "generic-job" },
	)
	expect(submitVideo).toHaveBeenCalledWith(
		expect.objectContaining({
			model: "minimax-h3",
			prompt: "A paper boat drifts across a puddle.",
			width: 608,
			height: 1024,
			duration_seconds: 1,
		}),
		expect.any(AbortSignal),
		expect.any(Function),
	)
	expect(vi.mocked(submitVideo).mock.calls[0][0].reference).toBeUndefined()
	expect(vi.mocked(submitVideo).mock.calls[0][0].include_audio).toBe(true)
})
it.each(["generate_video"])("allows %s larger canvases, fifteen seconds and custom sampling", async () => {
	await execute(
		{
			model: "minimax-h3",
			prompt: "scene",
			width: 1344,
			height: 768,
			duration_seconds: 15,
			steps: 40,
			guidance: 3,
			negative_prompt: "flicker",
			reference_image_size: "max",
		},
		{ parentJobId: "larger" },
	)
	expect(vi.mocked(submitVideo).mock.calls[0][0]).toMatchObject({
		width: 1344,
		height: 768,
		duration_seconds: 15,
		steps: 40,
		guidance: 3,
		negative_prompt: "flicker",
		reference_image_size: "max",
	})
})
it("uses image references without automatically injecting Clara's text identity", async () => {
	await execute(
		{
			model: "minimax-h3",
			prompt: "Clara beside another character from <Picture 2>",
			reference_images: [resolve("data/video/clara-reference.webp")],
		},
		{ parentJobId: "extra-ref" },
	)
	const input = vi.mocked(submitVideo).mock.calls[0][0]
	expect(input.reference_images).toHaveLength(1)
	expect(input.prompt).toBe("Clara beside another character from <Picture 2>")
	expect(input.provenance).toMatchObject({ identities: [] })
})
it("uses a WAN starting image without automatically injecting Clara's text identity", async () => {
	await execute(
		{ prompt: "Clara walks beside her dog.", start_frame: resolve("data/video/clara-reference.webp") },
		{ parentJobId: "wan-image-identity" },
	)
	expect(vi.mocked(submitVideo).mock.calls[0][0]).toMatchObject({
		prompt: "Clara walks beside her dog.",
		start_frame: { mime: "image/webp" },
		provenance: { identities: [] },
	})
})
it("passes all nine image references in order for generic generation", async () => {
	await execute(
		{
			model: "minimax-h3",
			prompt: "scene",
			reference_images: Array(9).fill(resolve("data/video/clara-reference.webp")),
		},
		{ parentJobId: "nine" },
	)
	expect(vi.mocked(submitVideo).mock.calls[0][0].reference_images).toHaveLength(9)
})
it.each([
	{ reference_images: Array(10).fill("/missing.png") },
	{ reference_videos: Array(4).fill("/missing.mp4") },
	{ reference_audios: Array(4).fill("/missing.wav") },
	{
		reference_images: Array(9).fill("/missing.png"),
		reference_videos: Array(3).fill("/missing.mp4"),
		reference_audios: ["/missing.wav"],
	},
])("rejects references beyond the model limits before reading them: %j", async (args) => {
	await expect(
		execute({ model: "minimax-h3", prompt: "scene", ...args }, { parentJobId: "bad-refs" }),
	).rejects.toThrow()
	expect(submitVideo).not.toHaveBeenCalled()
})
it.each(["generate_video"])("lets %s explicitly request a silent clip", async () => {
	await execute(
		{ model: "minimax-h3", prompt: "Clara watches a butterfly.", include_audio: false },
		{ parentJobId: "silent" },
	)
	expect(vi.mocked(submitVideo).mock.calls[0][0].include_audio).toBe(false)
})
it.each(["generate_video"])("rejects an invalid audio choice for %s", async () => {
	await expect(
		execute({ model: "minimax-h3", prompt: "scene", include_audio: "sometimes" }, { parentJobId: "invalid" }),
	).rejects.toThrow()
	expect(submitVideo).not.toHaveBeenCalled()
})
it.each([
	{ duration_seconds: 0 },
	{ duration_seconds: 1.1 },
	{ width: 1000 },
	{ steps: 0 },
	{ seed: -2 },
	{ width: 16416 },
	{ prompt: "" },
])("rejects invalid settings before accepting inference %j", async (args) => {
	await expect(
		execute({ model: "minimax-h3", prompt: "scene", ...args }, { parentJobId: "bad-job" }),
	).rejects.toThrow()
	expect(submitVideo).not.toHaveBeenCalled()
})
it("rejects an unknown model before creating a starting image", async () => {
	await expect(execute({ model: "missing", prompt: "Waving" }, { parentJobId: "bad-job" })).rejects.toThrow(
		"Unknown video model",
	)
	expect(submitVideo).not.toHaveBeenCalled()
})
it.each([{ ok: true } as const, { ok: false, error: "Phone offline" } as const])(
	"publishes completed video and preview and reports display delivery: %j",
	async (display) => {
		vi.mocked(displayGeneratedMedia).mockResolvedValueOnce(display)
		vi.mocked(saveAssetFile).mockImplementation((_path, filename, mimeType) =>
			Promise.resolve({
				id: filename,
				filename,
				mimeType,
				sizeBytes: 100,
				url: `/api/assets/${filename}`,
			}),
		)
		const result = await completeVideo({
			id: "finished",
			status: "succeeded",
			result: {
				video_path: "/output/video.mp4",
				thumbnail_path: "/output/frame.png",
				report_path: "/output/report.json",
				width: 1024,
				height: 608,
				duration_seconds: 4,
			},
		})
		expect(result).toMatchObject({
			ok: true,
			attachments: [{ assetId: "video.mp4" }],
			data: { asset_id: "video.mp4", url: "/api/assets/video.mp4", thumbnail_asset_id: "video-preview.png" },
		})
		expect(result?.data?.display).toEqual(display)
		expect(displayGeneratedMedia).toHaveBeenCalledExactlyOnceWith("video.mp4", undefined)
		if (!display.ok) expect(result?.text).toContain("Do not regenerate")
		expect(saveAssetFile).toHaveBeenCalledWith(
			"/output/video.mp4",
			"video.mp4",
			"video/mp4",
			{
				tool: "generate_video",
				prompt: null,
				backend_job_id: "finished",
				parameters: null,
			},
			false,
		)
	},
)
it("preserves cancellation and uncertain outcomes without inventing attachments", async () => {
	expect(await completeVideo({ id: "x", status: "running" })).toBeNull()
	expect(await completeVideo({ id: "x", status: "unknown" })).toMatchObject({
		ok: false,
		data: { outcomeUnknown: true },
	})
	expect(await completeVideo({ id: "x", status: "cancelled" })).toMatchObject({
		ok: false,
		data: { cancelled: true },
	})
	expect(saveAssetFile).not.toHaveBeenCalled()
	expect(displayGeneratedMedia).not.toHaveBeenCalled()
})

it("loads both WAN endpoints and forwards all two-expert sampling controls", async () => {
	const frame = resolve("data/video/clara-reference.webp")
	await execute(
		{
			prompt: "She waves",
			start_frame: frame,
			end_frame: frame,
			frames: 17,
			fps: 12,
			steps: 7,
			switch_step: 3,
			seed: -1,
			guidance_high: 2,
			guidance_low: 1.5,
			shift_high: 7,
			shift_low: 6,
			sampler_high: "heun",
			sampler_low: "euler",
			scheduler_high: "normal",
			scheduler_low: "simple",
			tiled_vae: true,
			tile_size: 384,
			tile_overlap: 32,
			temporal_size: 24,
			temporal_overlap: 4,
		},
		{ parentJobId: "wan-options" },
	)
	const input = vi.mocked(submitVideo).mock.calls[0][0]
	expect(input).toMatchObject({
		model: "wan-remix",
		frames: 17,
		fps: 12,
		duration_seconds: 17 / 12,
		steps: 7,
		switch_step: 3,
		guidance_high: 2,
		guidance_low: 1.5,
		shift_high: 7,
		shift_low: 6,
		sampler_high: "heun",
		sampler_low: "euler",
		scheduler_high: "normal",
		scheduler_low: "simple",
		tiled_vae: true,
		tile_size: 384,
		tile_overlap: 32,
		temporal_size: 24,
		temporal_overlap: 4,
		include_audio: false,
		start_frame: { mime: "image/webp" },
		end_frame: { mime: "image/webp" },
	})
	expect(input.seed).toBeGreaterThanOrEqual(0)
	expect(input.prompt).toBe("She waves")
	expect(input.negative_prompt).toBeUndefined()
	expect(input.provenance).toMatchObject({ requested_seed: -1, video_recipe_sha256: expect.any(String) as unknown })
})
it("rounds requested WAN duration onto its native frame grid", async () => {
	await execute(
		{ prompt: "A boat", start_frame: resolve("data/video/clara-reference.webp"), duration_seconds: 2 },
		{ parentJobId: "wan-duration" },
	)
	expect(vi.mocked(submitVideo).mock.calls[0][0]).toMatchObject({ frames: 33, fps: 16, duration_seconds: 33 / 16 })
})
it.each([{ frames: 48 }, { switch_step: 8 }, { include_audio: true }, { tile_overlap: 256 }, { temporal_overlap: 32 }])(
	"rejects invalid WAN controls before submitting: %j",
	async (options) => {
		await expect(
			execute({ prompt: "scene", start_frame: "/missing.png", ...options }, { parentJobId: "wan-invalid" }),
		).rejects.toThrow()
		expect(submitVideo).not.toHaveBeenCalled()
	},
)

it("accepts a one-frame WAN preview at native sixteen-pixel dimensions", async () => {
	await execute(
		{
			prompt: "A boat",
			start_frame: resolve("data/video/clara-reference.webp"),
			frames: 1,
			width: 560,
			height: 752,
		},
		{ parentJobId: "wan-one-frame" },
	)
	expect(vi.mocked(submitVideo).mock.calls[0][0]).toMatchObject({
		frames: 1,
		width: 560,
		height: 752,
		duration_seconds: 1 / 16,
	})
})

it.each([true, false])("saves the same NSFW marker on a completed video and its preview: %s", async (nsfw) => {
	vi.mocked(saveAssetFile).mockImplementation((_path, filename, mimeType) =>
		Promise.resolve({ id: filename, filename, mimeType, sizeBytes: 1, url: `/api/assets/${filename}` }),
	)
	await completeVideo(
		{
			id: "classified",
			status: "succeeded",
			result: {
				video_path: "/output/video.mp4",
				thumbnail_path: "/output/frame.png",
				report_path: "/output/report.json",
				width: 640,
				height: 480,
				duration_seconds: 4,
			},
		},
		{ tool: "generate_video", parameters: { nsfw } },
	)
	expect(vi.mocked(saveAssetFile).mock.calls).toHaveLength(2)
	for (const call of vi.mocked(saveAssetFile).mock.calls) expect(call[4]).toBe(nsfw)
})

function renderJob(args: Record<string, unknown> = {}) {
	return {
		id: "accepted",
		callId: "private-render",
		name: "video_render",
		args,
		owner: { runId: "child-playbook", userId: "ari" },
	} as unknown as ToolJob
}
it("retains the public tool origin through a nested playbook", () => {
	state.origin = {
		id: "public-job",
		name: "generate_video",
		args: { prompt: "Original scene" },
		callId: "public-call",
		owner: { runId: "chat-run", sessionId: "chat" },
	} as unknown as ToolJob
	expect(
		videoOrigin(
			renderJob({ prompt: "Expanded scene", parameters: { prompt: "Expanded scene", start_frame: "opening" } }),
		),
	).toMatchObject({
		tool: "generate_video",
		job_id: "public-job",
		invocation_id: "chat-run:public-call",
		session_id: "chat",
		parameters: { start_frame: "opening" },
	})
})
it("observes an uncertain accepted submission instead of producing another clip", async () => {
	vi.mocked(submitVideo).mockRejectedValue(Object.assign(new Error("Lost response"), { outcomeUnknown: true }))
	expect(
		await execute({ model: "minimax-h3", prompt: "A boat", entities: [] }, { parentJobId: "accepted" }),
	).toMatchObject({ ok: true, data: { video_job_id: "accepted" } })
	expect(submitVideo).toHaveBeenCalledTimes(1)
	state.checkpoint = { accepted: true }
	vi.mocked(videoJobStatus).mockRejectedValue(new Error("Temporary observation failure"))
	expect(await renderVideo(renderJob(), signal)).toMatchObject({ ok: true, data: { video_job_id: "accepted" } })
	expect(submitVideo).toHaveBeenCalledTimes(1)
})
it("keeps a missing submitted job uncertain without reopening references", async () => {
	state.checkpoint = { accepted: true }
	expect(await renderVideo(renderJob({ start_frame: "/missing.png" }), signal)).toMatchObject({
		ok: false,
		data: { outcomeUnknown: true, video_job_id: "accepted" },
	})
	expect(submitVideo).not.toHaveBeenCalled()
})
it("retries partial publication using the saved video instead of copying it twice", async () => {
	const video = { id: "saved-video", url: "/api/assets/saved-video" }
	vi.mocked(getAsset).mockReturnValue(video as never)
	state.saved = [
		{
			shared: false,
			record: { id: "saved-video", mimeType: "video/mp4", provenance: { backend_job_id: "published" } },
		},
	]
	const job = {
		id: "published",
		status: "succeeded",
		result: {
			video_path: "/output/video.mp4",
			thumbnail_path: "/output/preview.png",
			report_path: "/output/report.json",
			width: 640,
			height: 480,
			duration_seconds: 4,
		},
	} as const
	vi.mocked(saveAssetFile).mockRejectedValueOnce(Object.assign(new Error("Disk full"), { errno: -28 }))
	const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined)
	try {
		await expect(completeVideo(job)).rejects.toBeInstanceOf(JobStorageError)
		vi.mocked(saveAssetFile).mockResolvedValueOnce({ id: "preview", url: "/api/assets/preview" } as never)
		expect(await completeVideo(job)).toMatchObject({ ok: true, attachments: [{ assetId: "saved-video" }] })
		for (const [path] of vi.mocked(saveAssetFile).mock.calls) expect(path).toBe("/output/preview.png")
	} finally {
		warn.mockRestore()
	}
})

it("resumes a crash before POST with frozen bytes even when the source has disappeared", async () => {
	const folder = await mkdtemp(join(tmpdir(), "video-frozen-")),
		frame = join(folder, "source.webp")
	try {
		await writeFile(frame, readFileSync(resolve("data/video/clara-reference.webp")))
		state.interruptAfterFreeze = true
		await expect(
			execute({ prompt: "Motion", start_frame: frame, seed: 42 }, { parentJobId: "accepted" }),
		).rejects.toThrow("after freezing")
		expect(submitVideo).not.toHaveBeenCalled()
		const frozen = (state.checkpoint as { input: VideoRequest }).input
		await rm(frame)
		expect(await renderVideo(renderJob(), signal)).toMatchObject({ ok: true, data: { video_job_id: "accepted" } })
		expect(submitVideo).toHaveBeenCalledExactlyOnceWith(frozen, signal, expect.any(Function))
		expect(frozen).toMatchObject({
			id: "accepted",
			start_frame: { mime: "image/webp", base64: expect.any(String) as unknown },
		})
		expect(state.checkpoint).toEqual({ accepted: true })
	} finally {
		await rm(folder, { recursive: true, force: true })
	}
})
it("reuses the exact request and ID after an uncertain submission that was never accepted", async () => {
	vi.mocked(submitVideo).mockRejectedValueOnce(Object.assign(new Error("Lost response"), { outcomeUnknown: true }))
	await execute({ prompt: "A boat", model: "minimax-h3", entities: [], seed: 42 }, { parentJobId: "accepted" })
	const frozen = vi.mocked(submitVideo).mock.calls[0][0]
	expect(await renderVideo(renderJob(), signal)).toMatchObject({ ok: true })
	expect(submitVideo).toHaveBeenCalledTimes(2)
	expect(vi.mocked(submitVideo).mock.calls[1][0]).toEqual(frozen)
	expect(state.checkpoint).toEqual({ accepted: true })
})

it.each(["snapshot", "ledger", "during observation"])(
	"does not resubmit a cancelled unaccepted video: %s",
	async (source) => {
		const job = renderJob()
		state.checkpoint = { input: { id: job.id, prompt: "Frozen" } as VideoRequest }
		if (source === "snapshot") job.cancelRequested = true
		if (source === "ledger") state.cancelRequested = true
		if (source === "during observation")
			vi.mocked(videoJobStatus).mockImplementationOnce(() => {
				state.cancelRequested = true
				return Promise.resolve(null)
			})
		expect(await renderVideo(job, signal)).toMatchObject({ ok: false, data: { cancelled: true } })
		expect(submitVideo).not.toHaveBeenCalled()
	},
)
it("checks durable cancellation again at the POST boundary after preflight", async () => {
	vi.mocked(submitVideo).mockImplementationOnce((_input, _signal, beforeSubmit) => {
		state.cancelRequested = true
		beforeSubmit?.()
		throw new Error("Cancelled request reached POST")
	})
	expect(await execute({ prompt: "A boat", model: "minimax-h3", entities: [] })).toMatchObject({
		ok: false,
		data: { cancelled: true },
	})
	expect(state.checkpoint).toHaveProperty("input")
})
it("continues observing an accepted video after cancellation without another submission", async () => {
	state.checkpoint = { accepted: true }
	state.cancelRequested = true
	vi.mocked(videoJobStatus).mockResolvedValue({ id: "accepted", status: "running" })
	expect(await renderVideo(renderJob(), signal)).toMatchObject({ ok: true, data: { video_job_id: "accepted" } })
	expect(submitVideo).not.toHaveBeenCalled()
})
it("retains the handle for cancellation when a submitted request loses its reply during abort", async () => {
	const controller = new AbortController()
	vi.mocked(submitVideo).mockImplementationOnce(() => {
		state.cancelRequested = true
		controller.abort()
		return Promise.reject(Object.assign(new Error("Reply lost during cancellation"), { outcomeUnknown: true }))
	})
	expect(
		await execute(
			{ prompt: "A boat", model: "minimax-h3", entities: [] },
			{ parentJobId: "accepted", signal: controller.signal },
		),
	).toMatchObject({ ok: true, data: { video_job_id: "accepted" } })
	expect(submitVideo).toHaveBeenCalledTimes(1)
})
