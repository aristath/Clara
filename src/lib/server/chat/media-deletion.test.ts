import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { existsSync, readdirSync, rmSync } from "node:fs"
import { join } from "node:path"
import { saveAssetBuffer, deleteAsset, getAssetPath, getAsset } from "./assets"
import { mediaCatalog } from "./media-catalog"
import { userDataDir } from "../core/users"
import { retryMediaDeletions, stopMediaCleanup } from "./media-deletion"
const references = vi.hoisted(() => ({ assets: new Set<string>(), pending: "" }))
vi.mock("./media-references", () => ({ mediaReferences: () => references }))
const created: string[] = []
async function asset(filename: string, mimeType: string, backend_job_id?: string) {
	const a = await saveAssetBuffer(Buffer.from(filename), {
		filename,
		mimeType,
		source: "tool",
		...(backend_job_id
			? {
					provenance: {
						tool:
							mimeType.startsWith("video") || filename === "video-preview.png"
								? "generate_video"
								: "generate_image",
						backend_job_id,
					},
				}
			: {}),
	})
	created.push(a.id)
	return a
}
beforeEach(() => {
	references.assets.clear()
	references.pending = ""
	vi.stubGlobal(
		"fetch",
		vi.fn(() => Promise.resolve(new Response(null, { status: 200 }))),
	)
})
afterEach(() => {
	stopMediaCleanup()
	for (const id of created.splice(0)) mediaCatalog().delete(id)
	rmSync(join(userDataDir(), "assets/.deletions"), { recursive: true, force: true })
	vi.unstubAllGlobals()
})
it("deletes the media, metadata, backup, owned preview and backend files", async () => {
	const video = await asset("video.mp4", "video/mp4", "video-job"),
		preview = await asset("video-preview.png", "image/png", "video-job")
	mediaCatalog().update(video.id, { ownedAssetIds: [preview.id] })
	const paths = [
		getAssetPath(video.id)!,
		getAssetPath(preview.id)!,
		mediaCatalog().path(video.id),
		mediaCatalog().path(preview.id),
	]
	expect(await deleteAsset(video.id)).toBe(true)
	for (const path of paths) {
		expect(existsSync(path)).toBe(false)
		expect(existsSync(path + ".bak")).toBe(false)
	}
	expect(fetch).toHaveBeenCalledWith(
		"http://127.0.0.1:8896/jobs/video-job",
		expect.objectContaining({ method: "DELETE" }),
	)
	expect(readdirSync(join(userDataDir(), "assets/.deletions"))).toEqual([])
})
it("recognises legacy video previews by their generating backend job", async () => {
	const video = await asset("video.mp4", "video/mp4", "legacy"),
		preview = await asset("video-preview.png", "image/png", "legacy")
	await deleteAsset(video.id)
	expect(getAsset(preview.id)).toBeNull()
})
it("preserves derivatives used independently by another item or conversation", async () => {
	const parent = await asset("story.json", "application/json"),
		shared = await asset("scene.png", "image/png"),
		other = await asset("other.json", "application/json")
	mediaCatalog().update(parent.id, { ownedAssetIds: [shared.id] })
	mediaCatalog().update(other.id, { ownedAssetIds: [shared.id] })
	await deleteAsset(parent.id)
	expect(getAsset(shared.id)).not.toBeNull()
	const second = await asset("second.json", "application/json")
	mediaCatalog().update(second.id, { ownedAssetIds: [shared.id] })
	references.assets.add(shared.id)
	await deleteAsset(second.id)
	expect(getAsset(shared.id)).not.toBeNull()
})
it("does not remove media used by pending work", async () => {
	const image = await asset("image.png", "image/png")
	references.pending = image.id
	await expect(deleteAsset(image.id)).rejects.toThrow("in use by pending work")
	expect(existsSync(getAssetPath(image.id)!)).toBe(true)
})
it("retains only a pending cleanup intent when backend deletion fails, then retries idempotently", async () => {
	const image = await asset("image.png", "image/png", "0123456789abcdef0123456789abcdef")
	vi.mocked(fetch).mockResolvedValueOnce(new Response(null, { status: 503 }))
	await expect(deleteAsset(image.id)).rejects.toThrow("cleanup is pending")
	expect(getAsset(image.id)).toBeNull()
	const path = join(userDataDir(), "assets/.deletions", image.id + ".json")
	expect(existsSync(path)).toBe(true)
	vi.mocked(fetch).mockResolvedValue(new Response(null, { status: 404 }))
	await retryMediaDeletions()
	expect(existsSync(path)).toBe(false)
})
it("keeps shared backend files until the last library owner is removed", async () => {
	const a = await asset("a.png", "image/png", "0123456789abcdef0123456789abcdef"),
		b = await asset("b.png", "image/png", "0123456789abcdef0123456789abcdef")
	await deleteAsset(a.id)
	expect(fetch).not.toHaveBeenCalled()
	await deleteAsset(b.id)
	expect(fetch).toHaveBeenCalledOnce()
})
it("cleans a legacy comic's generated scenes while preserving reused assets", async () => {
	const generated = await asset("generated.png", "image/png"),
		reused = await asset("uploaded.png", "image/png")
	const manifest = {
		schema: "clara.comic-strip",
		version: 1,
		scenes: [
			{ id: "new", asset_id: generated.id },
			{ id: "reused", asset_id: reused.id },
		],
		recipe: {
			scenes: [
				{ id: "new", prompt: "A tree" },
				{ id: "reused", asset_id: reused.id },
			],
		},
	}
	const comic = await saveAssetBuffer(Buffer.from(JSON.stringify(manifest)), {
		filename: "comic.json",
		mimeType: "application/vnd.clara.comic-strip+json",
	})
	created.push(comic.id)
	await deleteAsset(comic.id)
	expect(getAsset(generated.id)).toBeNull()
	expect(getAsset(reused.id)).not.toBeNull()
})
it("protects an output still being imported by pending backend work", async () => {
	const image = await asset("image.png", "image/png", "0123456789abcdef0123456789abcdef")
	references.pending = "backend 0123456789abcdef0123456789abcdef"
	await expect(deleteAsset(image.id)).rejects.toThrow("in use by pending work")
	expect(getAsset(image.id)).not.toBeNull()
})
