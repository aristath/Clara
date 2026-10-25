import { afterEach, expect, it, vi } from "vitest"
vi.mock("./client", () => ({ requireDisplayToken: vi.fn(() => Promise.resolve()) }))
vi.mock("../chat/media-catalog", () => ({ visibleMediaRecords: vi.fn() }))
vi.mock("../chat/assets", () => ({ getAssetLocalPath: vi.fn(() => "/approved-image") }))
vi.mock("../chat/media-response", () => ({ mediaResponse: vi.fn(() => Promise.resolve(new Response("image bytes"))) }))
vi.mock("../core/users", () => ({
	DEFAULT_USER_ID: "ari",
	runWithUserContext: vi.fn((_user: string, fn: () => unknown) => fn()),
}))
import { visibleMediaRecords, type VisibleMediaRecord } from "../chat/media-catalog"
import { mediaResponse } from "../chat/media-response"
import { runWithUserContext } from "../core/users"
import { requireDisplayToken } from "./client"
import { displayGallery } from "./gallery"
const request = (id?: string) => new Request("http://core/api/display/gallery" + (id ? "?asset_id=" + id : ""))
const image = (
	id: string,
	createdAt: number,
	source = "tool",
	nsfw = false,
	mimeType = "image/png",
	tool = "generate_image",
) =>
	({
		record: {
			id,
			createdAt,
			source,
			nsfw,
			mimeType,
			sha256: "a".repeat(64),
			provenance: { tool },
		},
	}) as unknown as VisibleMediaRecord
afterEach(() => vi.clearAllMocks())
it("selects exactly the five latest non-NSFW generated images in the primary library", async () => {
	vi.mocked(visibleMediaRecords).mockReturnValue([
		image("oldest", 1),
		image("second", 2),
		image("third", 3),
		image("fourth", 4),
		image("fifth", 5),
		image("newest", 6),
		image("nsfw", 100, "tool", true),
		image("upload", 101, "upload"),
		image("video", 102, "tool", false, "video/mp4"),
		image("attached", 103, "tool", false, "image/png", "attach_image"),
	])
	const req = request()
	const response = await displayGallery(req, new URL(req.url))
	const body = (await response.json()) as { items: { id: string }[]; interval_seconds: number }
	expect(body.items.map((i) => i.id)).toEqual(["newest", "fifth", "fourth", "third", "second"])
	expect(body.interval_seconds).toBe(10)
	expect(runWithUserContext).toHaveBeenCalledWith("ari", expect.any(Function))
	expect(response.headers.get("cache-control")).toBe("no-store")
})
it("rechecks NSFW and membership when fetching bytes, preventing stale or arbitrary downloads", async () => {
	vi.mocked(visibleMediaRecords).mockReturnValue([image("safe", 2), image("marked", 3, "tool", true)])
	for (const id of ["marked", "outside"]) {
		const req = request(id)
		await expect(displayGallery(req, new URL(req.url))).rejects.toMatchObject({ status: 404 })
	}
	expect(mediaResponse).not.toHaveBeenCalled()
	const req = request("safe")
	expect(await (await displayGallery(req, new URL(req.url))).text()).toBe("image bytes")
	expect(mediaResponse).toHaveBeenCalledWith(
		{ mimeType: "image/png", filename: "display-image" },
		"/approved-image",
		req,
	)
})
it("requires the dedicated phone token before inspecting any media", async () => {
	vi.mocked(requireDisplayToken).mockRejectedValueOnce(Object.assign(new Error("denied"), { status: 401 }))
	const req = request()
	await expect(displayGallery(req, new URL(req.url))).rejects.toMatchObject({ status: 401 })
	expect(visibleMediaRecords).not.toHaveBeenCalled()
})
