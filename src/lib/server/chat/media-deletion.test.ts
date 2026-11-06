import { afterAll, expect, it, vi } from "vitest"
import { existsSync, readdirSync, readFileSync, rmSync, mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { saveAssetBuffer, deleteAsset, getAssetPath, getAsset } from "./assets"
import { mediaCatalog } from "./media-catalog"
import { userDataDir, runWithUserContext } from "../core/users"
import { retryMediaDeletions, stopMediaCleanup } from "./media-deletion"
import runtime from "../core/runtime-config"
import { restartTestCoreOwner } from "../../../server/test-core-owner"
import { mediaQuery } from "./media-engine"
import { domainObservations } from "../core/domain-client"
const originalStores = runtime.media.imageStores
const references = vi.hoisted(() => ({ assets: new Set<string>(), pending: "" }))
const fault = vi.hoisted(() => ({ op: "", block: false, remaining: 0, after: false, attempts: 0 }))
vi.mock("./media-references", () => ({ mediaReferences: () => references }))
vi.mock("./media-engine", async (importOriginal) => {
	const actual = await importOriginal<typeof import("./media-engine")>()
	const query = <T>(request: Record<string, unknown>): T => {
		if (request.op === fault.op) {
			fault.attempts++
			if (fault.block || fault.remaining-- > 0) {
				if (fault.after) actual.mediaQuery(request)
				expect(domainObservations().active).toContainEqual(
					expect.objectContaining({ domain: "media", op: "delete", id: request.id }),
				)
				throw Object.assign(new Error("Acknowledgement storage unavailable"), { errno: -5, code: "EIO" })
			}
		}
		return actual.mediaQuery<T>(request)
	}
	return { ...actual, mediaQuery: Object.assign(query, { async: actual.mediaQuery.async }) }
})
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
const retired: string[] = []
afterAll(() => {
	for (const path of retired) rmSync(path, { recursive: true, force: true })
})
let fixtureId = 0
function mediaTest(name: string, work: () => Promise<void>) {
	it(name, () =>
		runWithUserContext(`media-delete-${fixtureId++}`, async () => {
			Object.assign(fault, { op: "", block: false, remaining: 0, after: false, attempts: 0 })
			runtime.media.imageStores = [join(userDataDir(), "test-image-store")]
			references.assets.clear()
			references.pending = ""
			vi.stubGlobal(
				"fetch",
				vi.fn(() => Promise.resolve(new Response(null, { status: 200 }))),
			)
			try {
				await work()
			} finally {
				stopMediaCleanup()
				for (const path of runtime.media.imageStores) rmSync(path, { recursive: true, force: true })
				runtime.media.imageStores = originalStores
				mediaCatalog().close()
				retired.push(userDataDir())
				vi.unstubAllGlobals()
			}
		}),
	)
}
mediaTest("deletes the media, metadata, backup, owned preview and backend files", async () => {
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
mediaTest("recognises legacy video previews by their generating backend job", async () => {
	const video = await asset("video.mp4", "video/mp4", "legacy"),
		preview = await asset("video-preview.png", "image/png", "legacy")
	await deleteAsset(video.id)
	expect(getAsset(preview.id)).toBeNull()
})
mediaTest("preserves derivatives used independently by another item or conversation", async () => {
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
mediaTest("does not remove media used by pending work", async () => {
	const image = await asset("image.png", "image/png")
	references.pending = image.id
	await expect(deleteAsset(image.id)).rejects.toThrow("in use by pending work")
	expect(existsSync(getAssetPath(image.id)!)).toBe(true)
})
mediaTest("retains only a pending cleanup intent when backend deletion fails, then retries idempotently", async () => {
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
mediaTest("keeps shared backend files until the last library owner is removed", async () => {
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
mediaTest("protects an output still being imported by pending backend work", async () => {
	const image = await asset("image.png", "image/png", "0123456789abcdef0123456789abcdef")
	references.pending = "backend 0123456789abcdef0123456789abcdef"
	await expect(deleteAsset(image.id)).rejects.toThrow("in use by pending work")
	expect(getAsset(image.id)).not.toBeNull()
})

mediaTest("retains confirmed backend cleanup through local failure and actual Core replacement", async () => {
	const video = await asset("video.mp4", "video/mp4", "retained-job")
	fault.op = "ack-delete-backend"
	fault.block = true
	const deleting = deleteAsset(video.id)
	void deleting.catch(() => undefined)
	try {
		await vi.waitFor(() => expect(fault.attempts).toBeGreaterThan(0))
		expect(fetch).toHaveBeenCalledOnce()
		await restartTestCoreOwner()
		expect(existsSync(join(userDataDir(), "assets/.deletions", video.id + ".json"))).toBe(true)
		fault.block = false
		expect(await deleting).toBe(true)
		expect(domainObservations().active).not.toContainEqual(
			expect.objectContaining({ domain: "media", op: "delete", id: video.id }),
		)
		expect(fetch).toHaveBeenCalledOnce()
	} finally {
		fault.block = false
		await deleting
	}
})

for (const op of ["ack-delete-backend", "complete-delete"]) {
	mediaTest(`does not repeat accepted backend cleanup after a lost ${op} reply`, async () => {
		const video = await asset("video.mp4", "video/mp4", "accepted-job")
		Object.assign(fault, { op, remaining: 1, after: true })
		expect(await deleteAsset(video.id)).toBe(true)
		expect(fetch).toHaveBeenCalledOnce()
		expect(readdirSync(join(userDataDir(), "assets/.deletions"))).toEqual([])
	})
}

mediaTest("retains accepted cleanup through damaged settlement data while other intents recover", async () => {
	const video = await asset("video.mp4", "video/mp4", "accepted-damaged-intent")
	const path = join(userDataDir(), "assets/.deletions", video.id + ".json")
	let original: Buffer | undefined
	vi.mocked(fetch).mockImplementation(() => {
		original = readFileSync(path)
		writeFileSync(path, "damaged local receipt")
		return Promise.resolve(new Response(null, { status: 200 }))
	})
	const warning = vi.spyOn(console, "warn").mockImplementation(() => undefined)
	const logging = vi.spyOn(console, "error").mockImplementation(() => undefined)
	const deleting = deleteAsset(video.id)
	void deleting.catch(() => undefined)
	try {
		await vi.waitFor(() => expect(warning).toHaveBeenCalled())
		expect(fetch).toHaveBeenCalledOnce()
		const healthy = await asset("healthy.txt", "text/plain")
		mediaQuery({
			op: "begin-delete",
			directory: join(userDataDir(), "assets"),
			usersDirectory: join(userDataDir(), ".."),
			id: healthy.id,
			now: Date.now(),
			references: { assets: [], pending: "" },
		})
		await retryMediaDeletions()
		expect(getAsset(healthy.id)).toBeNull()
		expect(existsSync(join(userDataDir(), "assets/.deletions", healthy.id + ".json"))).toBe(false)
		expect(fetch).toHaveBeenCalledOnce()
	} finally {
		if (original) writeFileSync(path, original)
		await deleting
		warning.mockRestore()
		logging.mockRestore()
	}
	expect(fetch).toHaveBeenCalledOnce()
})
