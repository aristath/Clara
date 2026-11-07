import { compactViewFixture } from "./compact-view-test-support"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, expect, it } from "vitest"
import { randomUUID } from "node:crypto"

const state = { root: "", user: "" }
import { runWithUserContext, userDataDir } from "../core/users"
import { deleteAsset, saveAssetBuffer } from "./assets"
import { toolMediaMessages, toPlanningWireMessages, toWireMessages, type IncomingChatMessage } from "./messages"
import { estimateTokens } from "./context-budget"
import { testTool, settleTestTools } from "../tools/native-tool-test-support"

beforeEach(async () => {
	state.root = await mkdtemp(join(tmpdir(), "clara-video-observations-"))
	state.user = "video-" + randomUUID()
})
afterEach(async () => {
	try {
		await settleTestTools()
	} finally {
		await Promise.all([
			rm(state.root, { recursive: true, force: true }),
			rm(
				own(() => userDataDir()),
				{ recursive: true, force: true },
			),
		])
	}
})

const own = <T>(fn: () => T) => runWithUserContext(state.user, fn)
const save = (mimeType = "video/mp4", filename = "animation.mp4") =>
	own(() => saveAssetBuffer(Buffer.from("media bytes"), { filename, mimeType, source: "tool" }))

it.each(["video/mp4", "image/gif"])("feeds %s tool attachments through native video input", async (mime) => {
	const asset = await save(mime)
	const wire = await own(() => toolMediaMessages([{ assetId: asset.id }]))
	expect(wire).toHaveLength(1)
	expect(wire[0].content).toContainEqual({
		type: "video_url",
		video_url: { url: `data:${mime};base64,${Buffer.from("media bytes").toString("base64")}` },
	})
	expect(estimateTokens(wire)).toBeGreaterThanOrEqual(32_768)
})

it("keeps images on image input and excludes audio from visual observations", async () => {
	const image = await save("image/png", "picture.png")
	const audio = await save("audio/wav", "sound.wav")
	const wire = await own(() => toolMediaMessages([{ assetId: image.id }, { assetId: audio.id }]))
	expect(wire).toHaveLength(1)
	expect(JSON.stringify(wire)).toContain("image_url")
	expect(JSON.stringify(wire)).not.toContain("video_url")
})

it("retains generated video vision through context projection, replay and budget planning", async () => {
	const asset = await save()
	const message: IncomingChatMessage = {
		role: "assistant",
		content: {
			version: 2,
			parts: [
				{ type: "tool_call", id: "generate", name: "generate_video", args: { prompt: "An animation" } },
				{ type: "tool_result", id: "generate", name: "generate_video", result: "Saved" },
				{
					type: "video",
					assetId: asset.id,
					filename: asset.filename,
					mimeType: asset.mimeType,
					source: "tool",
				},
			],
		},
	}
	const projected = compactViewFixture([message], state.root, "chat", 1)[0]
	const planning = own(() => toPlanningWireMessages(projected))
	const replay = await own(() => toWireMessages(projected))
	expect(JSON.stringify(planning)).toContain('"video_url"')
	expect(JSON.stringify(planning)).not.toContain("data:video")
	expect(JSON.stringify(replay)).toContain("data:video/mp4;base64,")
	expect(estimateTokens(planning)).toBeGreaterThanOrEqual(32_768)
})

it("supports explicit video parts in user messages and handles deleted videos", async () => {
	const asset = await save()
	const message: IncomingChatMessage = {
		role: "user",
		content: { parts: [{ type: "video", assetId: asset.id, filename: asset.filename, mimeType: asset.mimeType }] },
	}
	expect(JSON.stringify(await own(() => toWireMessages(message)))).toContain("data:video/mp4;base64,")
	await own(() => deleteAsset(asset.id))
	const wire = await own(() => toWireMessages(message))
	expect(JSON.stringify(wire)).toContain("no longer available")
	expect(JSON.stringify(wire)).not.toContain('"video_url"')
})

it("views saved animations without file tools and rejects another user's asset or a still image", async () => {
	const video = await save()
	const gif = await save("image/gif", "loop.gif")
	const image = await save("image/png", "still.png")
	const view = testTool("view_video")
	for (const asset of [video, gif]) {
		const result = await own(() => view.execute({ asset_id: asset.id }))
		expect(result).toMatchObject({ ok: true, attachments: [{ assetId: asset.id }] })
	}
	await expect(runWithUserContext("user-2", () => view.execute({ asset_id: video.id }))).rejects.toThrow("owned video")
	await expect(own(() => view.execute({ asset_id: image.id }))).rejects.toThrow("owned video")
})
