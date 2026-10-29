import { toolResultToText } from "./types"
import { afterEach, describe, expect, it, vi } from "vitest"
import { imageTools } from "./images"
import { readImageRecipe } from "../integrations/image-recipes"
import { readFile } from "node:fs/promises"
import { generateImage } from "../integrations/imagegen"
import { saveAssetBuffer, getAsset, reuseOrSaveImage } from "../chat/assets"
import { createRunToolExposure } from "../chat/tool-exposure"
import { displayGeneratedMedia } from "../display/generated-media"

vi.mock("../display/generated-media", () => ({
	displayGeneratedMedia: vi.fn(() => Promise.resolve({ ok: true })),
}))

vi.mock("../integrations/imagegen", async (original) => ({
	...(await original<typeof import("../integrations/imagegen")>()),
	generateImage: vi.fn(),
}))
vi.mock("../integrations/image-recipes", async (original) => {
	const actual = await original<typeof import("../integrations/image-recipes")>()
	return {
		...actual,
		readImageRecipe: vi.fn(() => {
			const config = actual.readImageRecipe()
			return { ...config, recipe: { ...config.recipe, default_model: "qwen-image-2.1" as const } }
		}),
	}
})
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

it.each(["chat", "inner_autonomy"] as const)(
	"automatically displays generated and edited images from %s runs",
	async (profile) => {
		vi.mocked(generateImage).mockResolvedValue({ buffer: Buffer.from("png"), jobId: "generated-image" })
		vi.mocked(saveAssetBuffer).mockResolvedValue({ id: "new-art", url: "/api/assets/new-art" } as Awaited<
			ReturnType<typeof saveAssetBuffer>
		>)
		const signal = new AbortController().signal
		for (const name of ["generate_image", "edit_image"]) {
			const result = await tool(name).execute(
				name === "edit_image"
					? { instruction: "Make it blue", input_path: "/tmp/source.png" }
					: { prompt: "A blue garden" },
				{ profile, signal },
			)
			expect(result).toMatchObject({
				ok: true,
				attachments: [{ assetId: "new-art" }],
				data: { display: { ok: true } },
			})
			expect(displayGeneratedMedia).toHaveBeenLastCalledWith("new-art", signal)
		}
		expect(displayGeneratedMedia).toHaveBeenCalledTimes(2)
	},
)
it("keeps a generated image successful when automatic display delivery fails", async () => {
	vi.mocked(generateImage).mockResolvedValue({ buffer: Buffer.from("png"), jobId: "generated-image" })
	vi.mocked(saveAssetBuffer).mockResolvedValue({ id: "saved-art", url: "/api/assets/saved-art" } as Awaited<
		ReturnType<typeof saveAssetBuffer>
	>)
	vi.mocked(displayGeneratedMedia).mockResolvedValueOnce({ ok: false, error: "Phone offline" })
	const result = await tool("generate_image").execute({ prompt: "A garden" })
	expect(result).toMatchObject({
		ok: true,
		attachments: [{ assetId: "saved-art" }],
		data: { display: { ok: false, error: "Phone offline" } },
	})
	expect(toolResultToText(result)).toContain("Do not regenerate")
	expect(generateImage).toHaveBeenCalledTimes(1)
})
it("does not send an image that could not be saved", async () => {
	vi.mocked(generateImage).mockResolvedValue({ buffer: Buffer.from("png"), jobId: "generated-image" })
	vi.mocked(saveAssetBuffer).mockRejectedValueOnce(new Error("Storage unavailable"))
	expect(await tool("generate_image").execute({ prompt: "A garden" })).toMatchObject({ ok: false })
	expect(displayGeneratedMedia).not.toHaveBeenCalled()
})

describe("image tools", () => {
	it("loads a local image for vision without calling image generation", async () => {
		vi.mocked(reuseOrSaveImage).mockResolvedValue({
			id: "seen",
			filename: "picture.png",
			mimeType: "image/png",
		} as Awaited<ReturnType<typeof saveAssetBuffer>>)
		const result = await tool("view_image").execute({ path: "/tmp/picture.png" })
		expect(result).toMatchObject({ ok: true, attachments: [{ assetId: "seen", alt: "picture.png" }] })
		expect(generateImage).not.toHaveBeenCalled()
		expect(displayGeneratedMedia).not.toHaveBeenCalled()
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
		await expect(exposure.execute("generate_image", { prompt: "a cat" })).rejects.toThrow()
		expect(generateImage).not.toHaveBeenCalled()
	})
	it("generates a stored chat attachment and passes cancellation through", async () => {
		const buffer = Buffer.from("png")
		vi.mocked(generateImage).mockResolvedValue({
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
			{ prompt: "a teapot", nsfw: true },
			{ signal, parentJobId: "tool-job", sessionId: "chat" },
		)
		expect(generateImage).toHaveBeenCalledWith(
			{
				prompt: "a teapot",
				model: "qwen-image-2.1-UC-int8_convrot.safetensors",
				explicit: false,
				negativePrompt: undefined,
				width: 1024,
				height: 1024,
				steps: 25,
				guidance: 1,
				seed: -1,
				references: [],
				transparentBackground: undefined,
				sampler: "euler",
				scheduler: "simple",
			},
			{ signal },
		)
		expect(saveAssetBuffer).toHaveBeenCalledWith(
			buffer,
			expect.objectContaining({ filename: "generated.png", mimeType: "image/png", source: "tool", nsfw: true }),
		)
		expect(vi.mocked(saveAssetBuffer).mock.calls[0][1].provenance).toMatchObject({
			tool: "generate_image",
			prompt: "a teapot",
			job_id: "tool-job",
			backend_job_id: "job_1",
			session_id: "chat",
			parameters: {
				width: 1024,
				height: 1024,
				steps: 25,
				guidance: 1,
				seed: -1,
				model_id: "qwen-image-2.1",
				sampler: "euler",
				scheduler: "simple",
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
		vi.mocked(generateImage).mockResolvedValue({ buffer: Buffer.from("png"), jobId: "job_1" })
		vi.mocked(saveAssetBuffer).mockResolvedValue({
			id: "asset_1",
			url: "/api/assets/asset_1",
			filename: "edited.png",
		} as Awaited<ReturnType<typeof saveAssetBuffer>>)
		const result = await tool("edit_image").execute({ input_path: "/tmp/a.png", instruction: "make it blue" })
		expect(result).toMatchObject({ ok: true, attachments: [{ assetId: "asset_1", alt: "edited.png" }] })
		expect(Buffer.isBuffer(vi.mocked(generateImage).mock.calls[0][0].references?.[0])).toBe(true)
		expect(generateImage).toHaveBeenCalledWith(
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
		expect(generateImage).not.toHaveBeenCalled()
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
			expect(vi.mocked(generateImage).mock.calls[0][0].references).toEqual([first, second])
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
		expect(vi.mocked(generateImage).mock.calls[0][0]).toMatchObject({
			width: 2048,
			height: 2048,
			steps: 80,
			guidance: 12,
			transparentBackground: true,
			sampler: "heun",
			scheduler: "karras",
		})
		expect(vi.mocked(generateImage).mock.calls[0][0].references).toHaveLength(10)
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
			expect(generateImage).not.toHaveBeenCalled()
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
		expect(generateImage).not.toHaveBeenCalled()
		expect(saveAssetBuffer).not.toHaveBeenCalled()
	})
	it("rejects old strength semantics explicitly", async () => {
		await expect(
			tool("edit_image").execute({ input_path: "/tmp/a.png", instruction: "blue", strength: 0.6 }),
		).rejects.toThrow("no img2img strength")
		expect(generateImage).not.toHaveBeenCalled()
	})
})

it("retains completed backend identity if asset storage fails instead of admitting a replayable failure", async () => {
	vi.mocked(generateImage).mockResolvedValueOnce({ buffer: Buffer.from("png"), jobId: "completed-job" })
	vi.mocked(saveAssetBuffer).mockRejectedValueOnce(new Error("Disk full"))
	const result = await tool("generate_image").execute({ prompt: "A scene" })
	expect(result).toMatchObject({
		ok: false,
		data: { outcomeUnknown: true, image_job_id: "completed-job", backend_status: "completed" },
	})
	expect(generateImage).toHaveBeenCalledOnce()
})

it("resolves editable defaults, composes verbatim identities and appends a selected trigger once", async () => {
	const config = readImageRecipe()
	vi.mocked(readImageRecipe).mockReturnValueOnce({ ...config, recipe: { ...config.recipe, default_model: "krea" } })
	const identities = [
		{
			subject: "Clara",
			description: "  Clara’s exact editable appearance.\nKeep it.  ",
			recipe_sha256: "a".repeat(64),
		},
	]
	await tool("generate_image").execute({ prompt: "Scene unchanged", identities, style: "retroanime" })
	expect(generateImage).toHaveBeenCalledWith(
		expect.objectContaining({
			model: "krea2_moody_v3_fp8.safetensors",
			steps: 8,
			guidance: 1,
			prompt: identities[0].description + "\n\nScene unchanged\n\nPurple retro anime style",
			references: [],
			style: { id: "retroanime", filename: "krea2_retroanime.safetensors", strength: 1 },
		}),
		expect.any(Object),
	)
	expect(vi.mocked(saveAssetBuffer).mock.calls.at(-1)![1].provenance?.parameters).toMatchObject({
		identities,
		image_recipe_sha256: expect.any(String) as unknown,
		style: { id: "retroanime" },
		reid: null,
	})
})
it("enables ReID for an explicitly supplied Krea reference, independently of a style", async () => {
	await tool("edit_image").execute({
		model: "krea",
		input_path: "/tmp/source.png",
		instruction: "Change the shirt",
		reid_strength: 0.7,
	})
	expect(generateImage).toHaveBeenCalledWith(
		expect.objectContaining({
			model: "krea2_moody_v3_fp8.safetensors",
			reidStrength: 0.7,
			references: [expect.any(Buffer)],
		}),
		expect.any(Object),
	)
})
it("rejects unsupported Krea/Qwen combinations before accepting a backend job", async () => {
	for (const args of [
		{ model: "missing" },
		{ model: "krea", style: "missing" },
		{ model: "qwen-image-2.1", style: "retroanime" },
		{ model: "krea", reference_paths: ["/tmp/a.png", "/tmp/b.png"] },
		{ model: "krea", transparent_background: true },
		{ model: "krea", style_strength: NaN },
		{ identities: [{ subject: "Clara", description: "" }] },
	])
		await expect(tool("generate_image").execute({ prompt: "Scene", ...args })).rejects.toThrow()
	expect(generateImage).not.toHaveBeenCalled()
})

it("uses an editable per-style strength unless the call overrides it", async () => {
	const config = readImageRecipe()
	const edited = {
		...config,
		styles: config.styles.map((style) => (style.id === "retroanime" ? { ...style, default_strength: 0.4 } : style)),
	}
	vi.mocked(readImageRecipe).mockReturnValueOnce(edited)
	await tool("generate_image").execute({ model: "krea", prompt: "Scene", style: "retroanime" })
	expect(vi.mocked(generateImage).mock.calls.at(-1)![0].style?.strength).toBe(0.4)
	vi.mocked(readImageRecipe).mockReturnValueOnce(edited)
	await tool("generate_image").execute({ model: "krea", prompt: "Scene", style: "retroanime", style_strength: 0.7 })
	expect(vi.mocked(generateImage).mock.calls.at(-1)![0].style?.strength).toBe(0.7)
})

it.each([undefined, false, true])(
	"passes explicit=%s independently of prompt and style and records its resolved value",
	async (explicit) => {
		await tool("generate_image").execute({
			model: "krea",
			prompt: "An explicit anatomical description",
			style: "retroanime",
			...(explicit === undefined ? {} : { explicit }),
		})
		expect(vi.mocked(generateImage).mock.calls.at(-1)![0]).toMatchObject({
			explicit: explicit === true,
			style: { id: "retroanime", filename: "krea2_retroanime.safetensors", strength: 1 },
		})
		expect(vi.mocked(saveAssetBuffer).mock.calls.at(-1)![1].provenance?.parameters).toMatchObject({
			explicit: explicit === true,
		})
	},
)

it("rejects explicit anatomy adapters for Qwen before submitting a job", async () => {
	await expect(
		tool("generate_image").execute({ model: "qwen-image-2.1", prompt: "A garden", explicit: true }),
	).rejects.toThrow("Krea")
	expect(generateImage).not.toHaveBeenCalled()
})
