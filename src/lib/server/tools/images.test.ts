import { afterEach, describe, expect, it, vi } from "vitest"
import { imageTools } from "./images"
import { generateQwenImage } from "../integrations/imagegen"
import { saveAssetBuffer } from "../chat/assets"
import { createRunToolExposure } from "../chat/tool-exposure"

vi.mock("../integrations/imagegen", () => ({ generateQwenImage: vi.fn() }))
vi.mock("../chat/assets", async (original) => ({
	...(await original<typeof import("../chat/assets")>()),
	saveAssetBuffer: vi.fn(),
}))
vi.mock("node:fs/promises", async (original) => ({
	...(await original<typeof import("node:fs/promises")>()),
	stat: vi.fn().mockResolvedValue({ size: 100 }),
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
		const group = JSON.parse(await exposure.execute("capability_tools", { parent: "core:images" })) as {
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
		vi.mocked(generateQwenImage).mockResolvedValue({ buffer, jobId: "job_1" })
		vi.mocked(saveAssetBuffer).mockResolvedValue({
			id: "asset_1",
			url: "/api/assets/asset_1",
			filename: "generated.png",
		} as Awaited<ReturnType<typeof saveAssetBuffer>>)
		const signal = new AbortController().signal
		const result = await tool("generate_image").execute({ prompt: "a teapot" }, { signal })
		expect(generateQwenImage).toHaveBeenCalledWith(
			{
				prompt: "a teapot",
				negativePrompt: undefined,
				width: 1024,
				height: 1024,
				steps: 25,
				guidance: 3,
				seed: -1,
				reference: undefined,
			},
			{ signal },
		)
		expect(saveAssetBuffer).toHaveBeenCalledWith(buffer, {
			filename: "generated.png",
			mimeType: "image/png",
			source: "tool",
		})
		expect(result).toContain("/api/assets/asset_1")
	})
	it("uses the uploaded image as a reference, with derived dimensions", async () => {
		vi.mocked(generateQwenImage).mockResolvedValue({ buffer: Buffer.from("png"), jobId: "job_1" })
		vi.mocked(saveAssetBuffer).mockResolvedValue({
			id: "asset_1",
			url: "/api/assets/asset_1",
			filename: "edited.png",
		} as Awaited<ReturnType<typeof saveAssetBuffer>>)
		await tool("edit_image").execute({ input_path: "/tmp/a.png", instruction: "make it blue" })
		expect(Buffer.isBuffer(vi.mocked(generateQwenImage).mock.calls[0][0].reference)).toBe(true)
		expect(generateQwenImage).toHaveBeenCalledWith(
			expect.objectContaining({ prompt: "make it blue", width: 256, height: 256 }),
			expect.any(Object),
		)
	})
	it.each([
		{ width: 1000 },
		{ width: 1536, height: 1536 },
		{ steps: 0 },
		{ steps: 2.5 },
		{ seed: -2 },
		{ guidance: 11 },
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
