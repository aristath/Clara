import { beforeEach, afterEach, expect, it, vi } from "vitest"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { getAsset, getAssetLocalPath, saveAssetBuffer } from "../chat/assets"
import { testTool as tool, testToolContext, settleTestTools } from "./native-tool-test-support"
import type { ToolResult } from "./types"

const physical = vi.hoisted(() =>
	vi.fn<
		(
			...args: Parameters<typeof import("../../../server/tool-playbook-effect").manualPlaybookEffect>
		) => Promise<unknown>
	>(),
)
vi.mock("../../../server/tool-playbook-effect", () => ({ manualPlaybookEffect: physical }))
const png = Buffer.from(
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/l1sAAAAASUVORK5CYII=",
	"base64",
)
let directory: string
beforeEach(() => {
	directory = mkdtempSync(join(tmpdir(), "clara-native-images-"))
	physical.mockReset()
})
afterEach(async () => {
	try {
		await settleTestTools()
	} finally {
		rmSync(directory, { recursive: true, force: true })
	}
})

it.each(["generate_image", "edit_image"])(
	"delegates %s to the editable playbook without changing caller inputs",
	async (name) => {
		const args =
			name === "generate_image" ? { prompt: "Scene" } : { instruction: "Blue shirt", input_path: "owned-image" }
		const before = structuredClone(args)
		const ctx = testToolContext({ parentJobId: "accepted-job", signal: new AbortController().signal })
		ctx.invocation!.owner.parentJobId = "accepted-job"
		physical.mockResolvedValueOnce({
			output: JSON.stringify({
				type: "playbook-result",
				result: { ok: true, text: "Saved", attachments: [{ assetId: "saved" }] },
			}),
		})
		expect(await tool(name).execute(args, ctx)).toMatchObject({ ok: true, attachments: [{ assetId: "saved" }] })
		expect(physical).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({
				playbookId: "generate-clara-image",
				inputs: { ...args, operation: name === "edit_image" ? "edit" : "generate" },
			}),
			expect.objectContaining({ owner: expect.objectContaining({ parentJobId: "accepted-job" }) as unknown }),
			expect.any(AbortSignal),
		)
		expect(args).toEqual(before)
	},
)

it("loads image pixels without generation", async () => {
	const path = join(directory, "picture.png")
	writeFileSync(path, png)
	const result = (await tool("view_image").execute({ path })) as ToolResult
	expect(result).toMatchObject({ ok: true, attachments: [{ alt: "picture.png" }] })
	expect(getAsset(result.attachments![0].assetId)).toMatchObject({ filename: "picture.png", mimeType: "image/png" })
	expect(physical).not.toHaveBeenCalled()
})

it("attaches an owned image without generation", async () => {
	const asset = await saveAssetBuffer(png, {
		id: "seen",
		filename: "picture.png",
		mimeType: "image/png",
		source: "tool",
	})
	expect(await tool("view_image").execute({ asset_id: asset.id })).toMatchObject({
		ok: true,
		attachments: [{ assetId: "seen" }],
	})
	expect(physical).not.toHaveBeenCalled()
})

it("attaches a local image without generation", async () => {
	const asset = await saveAssetBuffer(png, {
		id: "attached",
		filename: "picture.png",
		mimeType: "image/png",
		source: "tool",
	})
	expect(await tool("attach_image").execute({ path: getAssetLocalPath(asset.id), alt: "Picture" })).toMatchObject({
		ok: true,
		attachments: [{ assetId: "attached", alt: "Picture" }],
	})
	expect(physical).not.toHaveBeenCalled()
})
