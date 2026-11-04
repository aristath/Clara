import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { existsSync, readdirSync, rmSync, mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { saveAssetBuffer, deleteAsset, getAssetPath, getAsset } from "./assets"
import { mediaCatalog } from "./media-catalog"
import { userDataDir } from "../core/users"
import { retryMediaDeletions, stopMediaCleanup } from "./media-deletion"
import runtime from "../core/runtime-config"
const originalStores = runtime.media.imageStores
const references = vi.hoisted(() => ({ assets: new Set<string>(), pending: "" }))
vi.mock("./media-references", () => ({ mediaReferences: () => references }))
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
	return a
}
beforeEach(() => {
	runtime.media.imageStores = [join(userDataDir(), "test-image-store")]
	references.assets.clear()
	references.pending = ""
	vi.stubGlobal(
		"fetch",
		vi.fn(() => Promise.resolve(new Response(null, { status: 200 }))),
	)
})
afterEach(() => {
	stopMediaCleanup()
	for (const path of runtime.media.imageStores) rmSync(path, { recursive: true, force: true })
	runtime.media.imageStores = originalStores
	mediaCatalog().close()
	rmSync(join(userDataDir(), "assets"), { recursive: true, force: true })
	vi.unstubAllGlobals()
})
it("deletes the media, metadata, backup, owned preview and backend files", async () => {
	const video = await asset("video.mp4", "video/mp4", "video-job"),
		preview = await asset("video-preview.png", "image/png", "video-job")
	mediaCatalog().update(video.id, { ownedAssetIds: [preview.id] })
	const paths = [
		getAssetPath(video.id)!,
		getAssetPath(preview.id)!,
		join(userDataDir(), "assets", video.id + ".meta.json"),
		join(userDataDir(), "assets", preview.id + ".meta.json"),
	]
	expect(await deleteAsset(video.id)).toBe(true)
	for (const path of paths) {
		expect(existsSync(path)).toBe(false)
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
	const folder = join(runtime.media.imageStores[0], "jobs", "0123456789abcdef0123456789abcdef")
	mkdirSync(folder, { recursive: true })
	writeFileSync(join(folder, "job.json"), JSON.stringify({ status: "generating" }))
	await expect(deleteAsset(image.id)).rejects.toThrow("cleanup is pending")
	expect(getAsset(image.id)).toBeNull()
	const path = join(userDataDir(), "assets/.deletions", image.id + ".json")
	expect(existsSync(path)).toBe(true)
	writeFileSync(join(folder, "job.json"), JSON.stringify({ status: "completed" }))
	await retryMediaDeletions()
	expect(existsSync(path)).toBe(false)
})
it("keeps shared backend files until the last library owner is removed", async () => {
	const a = await asset("a.png", "image/png", "0123456789abcdef0123456789abcdef"),
		b = await asset("b.png", "image/png", "0123456789abcdef0123456789abcdef")
	const folder = join(runtime.media.imageStores[0], "output", "0123456789abcdef0123456789abcdef")
	mkdirSync(folder, { recursive: true })
	writeFileSync(join(folder, "image.png"), "retained")
	await deleteAsset(a.id)
	expect(existsSync(folder)).toBe(true)
	await deleteAsset(b.id)
	expect(existsSync(folder)).toBe(false)
	expect(fetch).not.toHaveBeenCalled()
})
it("protects an output still being imported by pending backend work", async () => {
	const image = await asset("image.png", "image/png", "0123456789abcdef0123456789abcdef")
	references.pending = "backend 0123456789abcdef0123456789abcdef"
	await expect(deleteAsset(image.id)).rejects.toThrow("in use by pending work")
	expect(getAsset(image.id)).not.toBeNull()
})
