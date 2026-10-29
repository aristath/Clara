import { beforeEach, afterEach, expect, it, vi } from "vitest"
import { mkdir, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { SHARED_DIR } from "../core/paths"
import { runWithUserContext } from "../core/users"
import { saveAssetBuffer } from "../chat/assets"
import { displayGeneratedMedia } from "./generated-media"

const image = Buffer.from(
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/l1sAAAAASUVORK5CYII=",
	"base64",
)
const deliveries: { metadata: Record<string, unknown>; bytes: Buffer }[] = []
let offline = false
beforeEach(async () => {
	await mkdir(SHARED_DIR, { recursive: true })
	await writeFile(
		join(SHARED_DIR, "phone-display.json"),
		JSON.stringify({ url: "http://phone.invalid", token: "test-phone-token-long-enough-for-display" }),
	)
	deliveries.length = 0
	offline = false
	vi.stubGlobal(
		"fetch",
		vi.fn<typeof fetch>(async (url, init) => {
			expect(url).toBe("http://phone.invalid/display")
			const headers = init?.headers as Record<string, string>
			const chunks: Uint8Array[] = []
			for await (const chunk of init?.body as unknown as AsyncIterable<Uint8Array>) chunks.push(chunk)
			deliveries.push({
				metadata: JSON.parse(Buffer.from(headers["x-clara-display"], "base64").toString()) as Record<
					string,
					unknown
				>,
				bytes: Buffer.concat(chunks),
			})
			if (offline) throw new Error("Phone offline")
			return new Response(JSON.stringify({ online: true, mode: "media" }))
		}),
	)
})
afterEach(() => vi.unstubAllGlobals())

it.each([
	["ari", "image/png"],
	["clara", "image/png"],
	["ari", "video/mp4"],
	["clara", "video/mp4"],
])("sends only the saved artwork from %s (%s), retaining its NSFW classification", async (user, mimeType) => {
	await runWithUserContext(user, async () => {
		const video = mimeType === "video/mp4"
		const bytes = video ? Buffer.from("Generated video bytes") : image
		const asset = await saveAssetBuffer(bytes, {
			filename: video ? "animation.mp4" : "generated.png",
			mimeType,
			source: "tool",
			nsfw: true,
			provenance: {
				tool: video ? "generate_video" : "generate_image",
				prompt: "Private generation instructions",
			},
		})
		expect(await displayGeneratedMedia(asset.id)).toEqual({ ok: true })
		expect(deliveries).toEqual([
			{
				metadata: {
					mode: "media",
					expression: "calm",
					text: "",
					mime: mimeType,
					nsfw: true,
					asset_id: asset.id,
				},
				bytes,
			},
		])
	})
})
it("reports an offline phone separately from the stored asset", async () => {
	const asset = await saveAssetBuffer(image, { filename: "saved.png", mimeType: "image/png" })
	offline = true
	expect(await displayGeneratedMedia(asset.id)).toEqual({ ok: false, error: "Phone offline" })
	expect(deliveries).toHaveLength(1)
})
