import { startTestPhoneDisplay } from "./native-display-test-support"
import { randomUUID } from "node:crypto"
import { readFileSync, renameSync, rmSync } from "node:fs"
import { join } from "node:path"
import { beforeAll, afterAll, afterEach, expect, it, vi } from "vitest"
import { getToolJobStore } from "$lib/server/tools/jobs/runtime-store"
import { dispatchToolJob, waitForToolJob, stopToolJobs } from "$lib/server/tools/jobs/service"
import { getAssetLocalPath } from "$lib/server/chat/assets"
import { restartTestCoreOwner } from "./test-core-owner"
import { nativeImageRenderArgs } from "./native-image-test-support"
import { controlledVideoBackend } from "./native-video-test-support"

const physical = vi.hoisted(() => ({ submit: vi.fn() }))
const fixture = vi.hoisted(() => ({ directory: "" }))
vi.mock("$lib/server/core/app-root", async (original) => {
	const actual = await original<typeof import("$lib/server/core/app-root")>()
	const { mediaTestApp } = await import("./native-video-test-support")
	fixture.directory = mediaTestApp(actual.appRoot())
	return { ...actual, appRoot: () => fixture.directory }
})
let backend: Awaited<ReturnType<typeof controlledVideoBackend>>
beforeAll(async () => {
	backend = await controlledVideoBackend(fixture.directory, physical.submit)
})
afterEach(async () => {
	await stopToolJobs()
	vi.restoreAllMocks()
})
afterAll(async () => {
	await backend.close()
	rmSync(fixture.directory, { recursive: true, force: true })
})

it("repairs partial video publication after actual Core loss without submitting or polling the accepted video again", async () => {
	const store = getToolJobStore()
	const job = store.create({
		name: "video_render",
		callId: randomUUID(),
		args: { prompt: "Already rendered once" },
		owner: { userId: "user-1", runId: randomUUID(), workspace: "/tmp" },
		resources: ["video:gpu"],
		dependencies: [],
	})
	store.claim(job.id)
	store.pending(job.id, [{ kind: "video", id: "original-backend-handle" }], { ok: true, text: "Accepted" })
	const receipt = backend.complete("original-backend-handle")
	const preview = receipt.result.thumbnail_path
	const originalVideo = readFileSync(receipt.result.video_path)
	const originalPreview = readFileSync(preview)
	renameSync(preview, preview + ".held")
	const outcome = waitForToolJob(job.id).then(
		(value) => ({ value }),
		(error: unknown) => ({ error }),
	)
	let ids!: { video: string; thumbnail: string }
	try {
		await vi.waitFor(
			() => {
				expect(store.get(job.id)).toMatchObject({
					status: "pending",
					external: [{ id: "original-backend-handle", metadata: { receipt } }],
				})
				ids = store.readCheckpoint<{ assets: { video: string; thumbnail: string } }>(
					job.id,
					"video-submission.json",
				)!.assets
				expect(ids?.video).toBeTruthy()
				expect(readFileSync(getAssetLocalPath(ids.video))).toEqual(originalVideo)
			},
			{ timeout: 5000 },
		)
		const before = { ...ids }
		await restartTestCoreOwner("SIGKILL")
		const marker = join(fixture.directory, "healthy-image-calls")
		const healthy = await dispatchToolJob({
			name: "image_render",
			callId: randomUUID(),
			args: nativeImageRenderArgs(marker),
			owner: { userId: "user-1", runId: randomUUID(), workspace: "/tmp" },
			resources: ["video:gpu"],
			dependencies: [],
		})
		expect(healthy.ok).toBe(true)
		expect(readFileSync(marker, "utf8")).toBe("x")
		expect(store.get(job.id)?.status).toBe("pending")
		renameSync(preview + ".held", preview)
		expect(await outcome).toMatchObject({
			value: {
				ok: true,
				data: {
					video_job_id: "original-backend-handle",
					asset_id: before.video,
					thumbnail_asset_id: before.thumbnail,
				},
			},
		})
		expect(readFileSync(getAssetLocalPath(before.video))).toEqual(originalVideo)
		expect(readFileSync(getAssetLocalPath(before.thumbnail))).toEqual(originalPreview)
		expect(backend.requests).toEqual([{ method: "GET", path: "/jobs/original-backend-handle" }])
		expect(backend.errors).toEqual([])
		expect(physical.submit).not.toHaveBeenCalled()
	} finally {
		try {
			renameSync(preview + ".held", preview)
		} catch {
			/* already repaired */
		}
		await outcome
	}
})

let phone: Awaited<ReturnType<typeof startTestPhoneDisplay>>
beforeAll(async () => {
	phone = await startTestPhoneDisplay({ online: true, mode: "media" })
})
afterAll(async () => {
	await phone?.close()
})
