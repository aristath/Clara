import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { videoTools, completeVideo } from "./videos"
import { submitVideo, videoJobStatus, waitForVideo } from "../integrations/videogen"
import { saveAssetFile } from "../chat/assets"
import { getBuiltinToolCatalog, getBuiltinToolDefinitions } from "./registry"
import { executionResources } from "./execution-policy"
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
	waitForVideo: vi.fn(),
}))
vi.mock("../chat/assets", async (original) => ({
	...(await original<typeof import("../chat/assets")>()),
	saveAssetFile: vi.fn(),
}))
const tool = (name: string) => videoTools.find((value) => value.name === name)!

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
			{ tool: "generate_clara_animation", job_id: "clara-job", session_id: "chat", prompt: "Clara waves." },
		)
		for (const [, , , provenance] of vi.mocked(saveAssetFile).mock.calls)
			expect(provenance).toEqual({
				tool: "generate_clara_animation",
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
	vi.mocked(videoJobStatus).mockResolvedValue(null)
	vi.mocked(submitVideo).mockImplementation((input) => Promise.resolve({ id: input.id, status: "queued" }))
})
afterEach(() => vi.resetAllMocks())

it("exposes two discoverable GPU tools with distinct contracts and resource coordination", () => {
	for (const name of ["generate_video", "generate_clara_animation"]) {
		expect(getBuiltinToolCatalog().find((t) => t.name === name)?.category).toBe("Videos")
		expect(executionResources(name, {}, "ari")).toEqual(executionResources("generate_image", {}, "ari"))
	}
	const definition = getBuiltinToolDefinitions().find(
		(t) => t.type === "function" && t.function.name === "generate_clara_animation",
	)!
	if (definition.type !== "function") throw new Error("Missing animation tool")
	expect(Object.keys(definition.function.parameters!.properties!)).toEqual(
		expect.arrayContaining([
			"prompt",
			"duration_seconds",
			"seed",
			"include_audio",
			"reference_images",
			"reference_videos",
			"reference_audios",
			"width",
			"height",
			"steps",
			"guidance",
		]),
	)
})
it("snapshots Clara's shared text identity while leaving expression and setting to the caller", async () => {
	const signal = new AbortController().signal
	const result = await tool("generate_clara_animation").execute(
		{ model: "minimax-h3", prompt: "Smiling, she waves beneath an olive tree.", seed: 42 },
		{ parentJobId: "stable-job", signal },
	)
	const [input, forwarded] = vi.mocked(submitVideo).mock.calls[0]
	expect(input).toMatchObject({
		id: "stable-job",
		width: 1024,
		height: 608,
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
	expect(waitForVideo).not.toHaveBeenCalled()
})
it("reconnects to an accepted job without reopening references or resubmitting", async () => {
	vi.mocked(videoJobStatus).mockResolvedValue({ id: "stable-job", status: "running" })
	await tool("generate_video").execute(
		{ prompt: "scene", reference_images: ["/missing/reference.jpg"] },
		{ parentJobId: "stable-job" },
	)
	expect(submitVideo).not.toHaveBeenCalled()
})
it("supports a generic text-only clip without adding Clara's appearance or style", async () => {
	await tool("generate_video").execute(
		{
			model: "minimax-h3",
			prompt: "A paper boat drifts across a puddle.",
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
		undefined,
	)
	expect(vi.mocked(submitVideo).mock.calls[0][0].reference).toBeUndefined()
	expect(vi.mocked(submitVideo).mock.calls[0][0].include_audio).toBe(true)
})
it.each(["generate_video", "generate_clara_animation"])(
	"allows %s larger canvases, fifteen seconds and custom sampling",
	async (name) => {
		await tool(name).execute(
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
	},
)
it("uses image references without automatically injecting Clara's text identity", async () => {
	await tool("generate_clara_animation").execute(
		{
			model: "minimax-h3",
			prompt: "Clara beside another character from <Picture 2>",
			reference_images: [resolve("data/video/clara-reference.webp")],
		},
		{ parentJobId: "extra-ref" },
	)
	const input = vi.mocked(submitVideo).mock.calls[0][0]
	expect(input.reference_images).toBeUndefined()
	expect(input.reference).toBeDefined()
	expect(input.prompt).toBe("Clara beside another character from <Picture 2>")
	expect(input.provenance).toMatchObject({ identities: [] })
})
it("uses a WAN starting image without automatically injecting Clara's text identity", async () => {
	await tool("generate_clara_animation").execute(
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
	await tool("generate_video").execute(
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
		tool("generate_video").execute({ model: "minimax-h3", prompt: "scene", ...args }, { parentJobId: "bad-refs" }),
	).rejects.toThrow("at most 9")
	expect(submitVideo).not.toHaveBeenCalled()
})
it.each(["generate_video", "generate_clara_animation"])("lets %s explicitly request a silent clip", async (name) => {
	await tool(name).execute(
		{ model: "minimax-h3", prompt: "Clara watches a butterfly.", include_audio: false },
		{ parentJobId: "silent" },
	)
	expect(vi.mocked(submitVideo).mock.calls[0][0].include_audio).toBe(false)
})
it.each(["generate_video", "generate_clara_animation"])("rejects an invalid audio choice for %s", async (name) => {
	await expect(
		tool(name).execute(
			{ model: "minimax-h3", prompt: "scene", include_audio: "sometimes" },
			{ parentJobId: "invalid" },
		),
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
		tool("generate_video").execute({ model: "minimax-h3", prompt: "scene", ...args }, { parentJobId: "bad-job" }),
	).rejects.toThrow()
	expect(submitVideo).not.toHaveBeenCalled()
})
it("rejects unsupported checkpoint options rather than silently ignoring them", async () => {
	await expect(
		tool("generate_clara_animation").execute(
			{ model: "minimax-h3", prompt: "Waving", first_frame: "/other.jpg" },
			{ parentJobId: "bad-job" },
		),
	).rejects.toThrow("Unsupported video option")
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
	await tool("generate_video").execute(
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
	await tool("generate_video").execute(
		{ prompt: "A boat", start_frame: resolve("data/video/clara-reference.webp"), duration_seconds: 2 },
		{ parentJobId: "wan-duration" },
	)
	expect(vi.mocked(submitVideo).mock.calls[0][0]).toMatchObject({ frames: 33, fps: 16, duration_seconds: 33 / 16 })
})
it.each([{ frames: 48 }, { switch_step: 8 }, { include_audio: true }, { tile_overlap: 256 }, { temporal_overlap: 32 }])(
	"rejects invalid WAN controls before submitting: %j",
	async (options) => {
		await expect(
			tool("generate_video").execute(
				{ prompt: "scene", start_frame: "/missing.png", ...options },
				{ parentJobId: "wan-invalid" },
			),
		).rejects.toThrow()
		expect(submitVideo).not.toHaveBeenCalled()
	},
)

it("accepts a one-frame WAN preview at native sixteen-pixel dimensions", async () => {
	await tool("generate_video").execute(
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
