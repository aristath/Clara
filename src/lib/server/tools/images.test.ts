import { afterEach, expect, it, vi } from "vitest"
import { imageTools } from "./images"
import { executeToolPlaybook } from "./playbooks"
import { getAsset, reuseOrSaveImage } from "../chat/assets"

vi.mock("./playbooks", () => ({ executeToolPlaybook: vi.fn() }))
vi.mock("../chat/assets", async (original) => ({
	...(await original<typeof import("../chat/assets")>()),
	getAsset: vi.fn(),
	reuseOrSaveImage: vi.fn(),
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
const tool = (name: string) => imageTools.find((value) => value.name === name)!
afterEach(() => vi.clearAllMocks())

it.each(["generate_image", "edit_image"])(
	"delegates %s to the editable playbook without changing caller inputs",
	async (name) => {
		const args =
			name === "generate_image"
				? { prompt: "Scene", entities: [] }
				: { instruction: "Blue shirt", input_path: "owned-image" }
		const before = structuredClone(args),
			ctx = { parentJobId: "accepted-job", signal: new AbortController().signal }
		vi.mocked(executeToolPlaybook).mockResolvedValueOnce({
			ok: true,
			text: "Saved",
			attachments: [{ assetId: "saved" }],
		})
		expect(await tool(name).execute(args, ctx)).toMatchObject({ ok: true, attachments: [{ assetId: "saved" }] })
		expect(executeToolPlaybook).toHaveBeenCalledWith(
			"generate-clara-image",
			{ ...args, operation: name === "edit_image" ? "edit" : "generate" },
			ctx,
		)
		expect(args).toEqual(before)
	},
)
it("loads image pixels without generation", async () => {
	vi.mocked(reuseOrSaveImage).mockResolvedValueOnce({
		id: "seen",
		filename: "picture.png",
		mimeType: "image/png",
	} as Awaited<ReturnType<typeof reuseOrSaveImage>>)
	expect(await tool("view_image").execute({ path: "/tmp/picture.png" })).toMatchObject({
		ok: true,
		attachments: [{ assetId: "seen" }],
	})
	expect(executeToolPlaybook).not.toHaveBeenCalled()
})
it("attaches an owned image without generation", async () => {
	vi.mocked(getAsset).mockReturnValueOnce({
		id: "seen",
		filename: "picture.png",
		mimeType: "image/png",
	} as NonNullable<ReturnType<typeof getAsset>>)
	expect(await tool("view_image").execute({ asset_id: "seen" })).toMatchObject({
		ok: true,
		attachments: [{ assetId: "seen" }],
	})
	expect(executeToolPlaybook).not.toHaveBeenCalled()
})
it("attaches a local image without generation", async () => {
	vi.mocked(reuseOrSaveImage).mockResolvedValueOnce({
		id: "attached",
		filename: "picture.png",
		mimeType: "image/png",
	} as Awaited<ReturnType<typeof reuseOrSaveImage>>)
	expect(await tool("attach_image").execute({ path: "/tmp/picture.png", alt: "Picture" })).toMatchObject({
		ok: true,
		attachments: [{ assetId: "attached", alt: "Picture" }],
	})
	expect(executeToolPlaybook).not.toHaveBeenCalled()
})
