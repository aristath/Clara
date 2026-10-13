import { toolResultToText } from "./types"
import { afterEach, describe, expect, it, vi } from "vitest"
import { imageTools } from "./images"
import { readFile } from "node:fs/promises"
import { generateQwenImage } from "../integrations/imagegen"
import { saveAssetBuffer, getAsset, reuseOrSaveImage } from "../chat/assets"
import { createRunToolExposure } from "../chat/tool-exposure"

vi.mock("../integrations/imagegen", async (original) => ({
	...(await original<typeof import("../integrations/imagegen")>()),
	generateQwenImage: vi.fn(),
}))
vi.mock("../chat/assets", async (original) => ({
	...(await original<typeof import("../chat/assets")>()),
	saveAssetBuffer: vi.fn(),
	reuseOrSaveImage: vi.fn(),
	getAsset: vi.fn(),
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
const tool = (name: string) => imageTools.find((t) => t.name === name)!
afterEach(() => vi.clearAllMocks())

describe("image tools", () => {
	it("loads a local image for vision without calling image generation", async () => {
		vi.mocked(reuseOrSaveImage).mockResolvedValue({
			id: "seen",
			filename: "picture.png",
			mimeType: "image/png",
		} as Awaited<ReturnType<typeof saveAssetBuffer>>)
		const result = await tool("view_image").execute({ path: "/tmp/picture.png" })
		expect(result).toMatchObject({ ok: true, attachments: [{ assetId: "seen", alt: "picture.png" }] })
		expect(generateQwenImage).not.toHaveBeenCalled()
	})

	it("reuses owned image assets and rejects missing, non-image, or ambiguous sources", async () => {
		vi.mocked(getAsset).mockReturnValue({
			id: "seen",
			filename: "picture.png",
			mimeType: "image/png",
		} as NonNullable<ReturnType<typeof getAsset>>)
		expect(await tool("view_image").execute({ asset_id: "seen" })).toMatchObject({
			ok: true,
			attachments: [{ assetId: "seen", alt: "picture.png" }],
		})
		expect(saveAssetBuffer).not.toHaveBeenCalled()
		expect(reuseOrSaveImage).not.toHaveBeenCalled()
		await expect(tool("view_image").execute({ asset_id: "seen", path: "/tmp/picture.png" })).rejects.toThrow(
			"exactly one",
		)
		vi.mocked(getAsset).mockReturnValue(null)
		await expect(tool("view_image").execute({ asset_id: "missing" })).rejects.toThrow("not found")
		vi.mocked(getAsset).mockReturnValue({ mimeType: "audio/wav" } as NonNullable<ReturnType<typeof getAsset>>)
		await expect(tool("view_image").execute({ asset_id: "audio" })).rejects.toThrow("supports PNG")
	})
	it("propagates chat cancellation through built-in capability dispatch", async () => {
		const exposure = createRunToolExposure({
			signal: AbortSignal.abort(),
			mcpServers: [],
			mcpLease: {
				handles: () => [],
				states: () => [],
				ensureConnected: () => Promise.resolve(null),
				release: () => Promise.resolve(),
			},
		})
		const group = JSON.parse(
			toolResultToText(await exposure.execute("capability_tools", { parent: "core:images" })),
		) as {
			tools: { name: string }[]
		}
		expect(group.tools.map((t) => t.name)).toEqual(
			expect.arrayContaining(["generate_image", "edit_image", "attach_image"]),
		)
		await expect(exposure.execute("generate_image", { prompt: "a cat" })).rejects.toThrow()
		expect(generateQwenImage).not.toHaveBeenCalled()
	})
	it("generates a stored chat attachment and passes cancellation through", async () => {
		const buffer = Buffer.from("png")
		vi.mocked(generateQwenImage).mockResolvedValue({
			buffer,
			jobId: "job_1",
			model: "qwen-image-2.1-UC-int8_convrot.safetensors",
			backend: "Intel OmniXPU ComfyUI",
		})
		vi.mocked(saveAssetBuffer).mockResolvedValue({
			id: "asset_1",
			url: "/api/assets/asset_1",
			filename: "generated.png",
		} as Awaited<ReturnType<typeof saveAssetBuffer>>)
		const signal = new AbortController().signal
		const result = await tool("generate_image").execute(
			{ prompt: "a teapot" },
			{ signal, parentJobId: "tool-job", sessionId: "chat" },
		)
		expect(generateQwenImage).toHaveBeenCalledWith(
			{
				prompt: "a teapot",
				negativePrompt: undefined,
				width: 1024,
				height: 1024,
				steps: 25,
				guidance: 1,
				seed: -1,
				references: [],
				transparentBackground: undefined,
				sampler: undefined,
				scheduler: undefined,
			},
			{ signal },
		)
		expect(saveAssetBuffer).toHaveBeenCalledWith(buffer, {
			filename: "generated.png",
			mimeType: "image/png",
			source: "tool",
			provenance: {
				tool: "generate_image",
				prompt: "a teapot",
				job_id: "tool-job",
				backend_job_id: "job_1",
				session_id: "chat",
				parameters: {
					prompt: "a teapot",
					width: 1024,
					height: 1024,
					steps: 25,
					guidance: 1,
					seed: -1,
					model: "qwen-image-2.1-UC-int8_convrot.safetensors",
					backend: "Intel OmniXPU ComfyUI",
					sampler: "euler",
					scheduler: "simple",
				},
			},
		})
		expect(toolResultToText(result)).toContain("/api/assets/asset_1")
		expect(result).toEqual(
			expect.objectContaining({
				ok: true,

				attachments: [{ assetId: "asset_1", alt: "generated.png" }],
			}),
		)
	})
	it("uses the uploaded image as a reference, with derived dimensions", async () => {
		vi.mocked(generateQwenImage).mockResolvedValue({ buffer: Buffer.from("png"), jobId: "job_1" })
		vi.mocked(saveAssetBuffer).mockResolvedValue({
			id: "asset_1",
			url: "/api/assets/asset_1",
			filename: "edited.png",
		} as Awaited<ReturnType<typeof saveAssetBuffer>>)
		const result = await tool("edit_image").execute({ input_path: "/tmp/a.png", instruction: "make it blue" })
		expect(result).toMatchObject({ ok: true, attachments: [{ assetId: "asset_1", alt: "edited.png" }] })
		expect(Buffer.isBuffer(vi.mocked(generateQwenImage).mock.calls[0][0].references?.[0])).toBe(true)
		expect(generateQwenImage).toHaveBeenCalledWith(
			expect.objectContaining({ prompt: "make it blue", width: 64, height: 64 }),
			expect.any(Object),
		)
	})
	it("attaches an existing image with the same structured metadata", async () => {
		vi.mocked(reuseOrSaveImage).mockResolvedValue({
			id: "asset_2",
			url: "/api/assets/asset_2",
			filename: "existing.png",
		} as Awaited<ReturnType<typeof saveAssetBuffer>>)
		const result = await tool("attach_image").execute({ path: "/tmp/existing.png", alt: "Existing picture" })
		expect(result).toMatchObject({ ok: true, attachments: [{ assetId: "asset_2", alt: "Existing picture" }] })
		expect(generateQwenImage).not.toHaveBeenCalled()
	})
	it.each(["generate_image", "edit_image"])(
		"passes multiple ordered references to %s without mutating caller arguments",
		async (name) => {
			const paths = ["/tmp/first.png", "/tmp/second.png"]
			const first = Buffer.from(
				"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/l1sAAAAASUVORK5CYII=",
				"base64",
			)
			const second = Buffer.concat([first, Buffer.from("second")])
			vi.mocked(readFile).mockResolvedValueOnce(first).mockResolvedValueOnce(second)
			await tool(name).execute({ prompt: "compose", instruction: "compose", reference_paths: paths })
			expect(vi.mocked(generateQwenImage).mock.calls[0][0].references).toEqual([first, second])
			expect(paths).toEqual(["/tmp/first.png", "/tmp/second.png"])
		},
	)
	it("supports ten references, native 2K dimensions, transparency and sampling controls", async () => {
		await tool("generate_image").execute({
			prompt: "scene",
			reference_paths: Array.from({ length: 10 }, (_, i) => `/tmp/${i}.png`),
			width: 2048,
			height: 2048,
			steps: 80,
			guidance: 12,
			transparent_background: true,
			sampler: "heun",
			scheduler: "karras",
		})
		expect(vi.mocked(generateQwenImage).mock.calls[0][0]).toMatchObject({
			width: 2048,
			height: 2048,
			steps: 80,
			guidance: 12,
			transparentBackground: true,
			sampler: "heun",
			scheduler: "karras",
		})
		expect(vi.mocked(generateQwenImage).mock.calls[0][0].references).toHaveLength(10)
	})
	it("prepends the base edit image before extra references", async () => {
		await tool("edit_image").execute({
			input_path: "/tmp/base.png",
			reference_paths: ["/tmp/style.png"],
			instruction: "restyle",
		})
		expect(vi.mocked(readFile).mock.calls.map(([path]) => path)).toEqual(["/tmp/base.png", "/tmp/style.png"])
	})
	it.each([null, "one.png", [1], [""], Array(11).fill("/tmp/a.png")])(
		"rejects malformed or excessive reference lists: %j",
		async (reference_paths) => {
			await expect(tool("generate_image").execute({ prompt: "scene", reference_paths })).rejects.toThrow()
			expect(generateQwenImage).not.toHaveBeenCalled()
		},
	)
	it("requires an edit reference and counts the legacy base image toward the model limit", async () => {
		await expect(tool("edit_image").execute({ instruction: "edit", reference_paths: [] })).rejects.toThrow(
			"requires",
		)
		await expect(
			tool("edit_image").execute({
				instruction: "edit",
				input_path: "/tmp/base.png",
				reference_paths: Array(10).fill("/tmp/a.png"),
			}),
		).rejects.toThrow("at most 10")
	})
	it.each([
		{ width: 1000 },
		{ width: 4128 },
		{ steps: 0 },
		{ steps: 2.5 },
		{ seed: -2 },
		{ guidance: -1 },
		{ prompt: "" },
	])("rejects invalid generation args before submitting %j", async (args) => {
		await expect(tool("generate_image").execute({ prompt: "a cat", ...args })).rejects.toThrow()
		expect(generateQwenImage).not.toHaveBeenCalled()
		expect(saveAssetBuffer).not.toHaveBeenCalled()
	})
	it("rejects old strength semantics explicitly", async () => {
		await expect(
			tool("edit_image").execute({ input_path: "/tmp/a.png", instruction: "blue", strength: 0.6 }),
		).rejects.toThrow("no img2img strength")
		expect(generateQwenImage).not.toHaveBeenCalled()
	})
})

it("retains completed backend identity if asset storage fails instead of admitting a replayable failure", async () => {
	vi.mocked(generateQwenImage).mockResolvedValueOnce({ buffer: Buffer.from("png"), jobId: "completed-job" })
	vi.mocked(saveAssetBuffer).mockRejectedValueOnce(new Error("Disk full"))
	const result = await tool("generate_image").execute({ prompt: "A scene" })
	expect(result).toMatchObject({
		ok: false,
		data: { outcomeUnknown: true, image_job_id: "completed-job", backend_status: "completed" },
	})
	expect(generateQwenImage).toHaveBeenCalledOnce()
})
