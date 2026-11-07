import { randomUUID } from "node:crypto"
import { afterEach, expect, it, vi } from "vitest"
import { getToolJobStore } from "$lib/server/tools/jobs/runtime-store"
import { dispatchToolJob, waitForToolJob, stopToolJobs } from "$lib/server/tools/jobs/service"
import { JobStorageError } from "$lib/server/tools/jobs/records"
import { restartTestCoreOwner } from "./test-core-owner"

const physical = vi.hoisted(() => ({
	status: vi.fn(),
	submit: vi.fn(),
	publish: vi.fn(),
	render: vi.fn(),
	image: vi.fn(),
}))
vi.mock("$lib/server/playbooks/image-render", () => ({ renderImage: physical.image }))
vi.mock("$lib/server/integrations/videogen", () => ({
	videoJobStatus: physical.status,
	submitVideo: physical.submit,
}))
vi.mock("$lib/server/playbooks/video-render", () => ({
	completeVideo: physical.publish,
	renderVideo: physical.render,
	videoOrigin: () => ({ tool: "generate_video" }),
}))

afterEach(async () => {
	await stopToolJobs()
	vi.restoreAllMocks()
})

it("retries only publication of the accepted video after local repair and actual Core replacement", async () => {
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
	const receipt = {
		id: "original-backend-handle",
		status: "succeeded",
		result: { video_path: "/controlled/retained/video.mp4", thumbnail_path: "/controlled/retained/preview.png" },
	}
	physical.status.mockResolvedValue(receipt)
	let repaired = false
	const result = { ok: true, text: "Original video published", attachments: [{ assetId: "original-video" }] }
	physical.publish.mockImplementation(() => {
		if (!repaired) throw new JobStorageError("Local publication storage is temporarily unavailable")
		return Promise.resolve(result)
	})
	const completed = waitForToolJob(job.id)
	// Observe and attach rejection handling before replacing the real owner.
	const outcome = completed.then(
		(value) => ({ value }),
		(error: unknown) => ({ error }),
	)
	await vi.waitFor(() => expect(physical.publish).toHaveBeenCalled(), { timeout: 5000 })
	expect(store.get(job.id)).toMatchObject({
		status: "pending",
		external: [{ id: "original-backend-handle", metadata: { receipt } }],
	})
	await restartTestCoreOwner()
	physical.image.mockResolvedValue({ ok: true, text: "Healthy GPU work completed" })
	await expect(
		dispatchToolJob({
			name: "image_render",
			callId: randomUUID(),
			args: {},
			owner: { userId: "user-1", runId: randomUUID(), workspace: "/tmp" },
			resources: ["video:gpu"],
			dependencies: [],
		}),
	).resolves.toEqual({ ok: true, text: "Healthy GPU work completed" })
	expect(store.get(job.id)?.status).toBe("pending")
	expect(physical.image).toHaveBeenCalledOnce()
	repaired = true
	await expect(outcome).resolves.toEqual({ value: result })
	expect(physical.status).toHaveBeenCalledOnce()
	for (const [observed] of physical.publish.mock.calls) expect(observed).toEqual(receipt)
	expect(physical.submit).not.toHaveBeenCalled()
	expect(physical.render).not.toHaveBeenCalled()
})
