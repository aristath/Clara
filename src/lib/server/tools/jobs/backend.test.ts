import { beforeEach, expect, it, vi } from "vitest"
import { invocationFingerprint } from "./invocation"
import type { ToolJob } from "./store"
const mocks = vi.hoisted(() => ({
	cancel: vi.fn(),
	video: vi.fn(),
	completeVideo: vi.fn(),
	render: vi.fn(),
	pending: vi.fn(),
	checkpoint: null as { input?: unknown; accepted?: boolean } | null,
}))
vi.mock("./runtime-store", () => ({
	getToolJobStore: () => ({
		pending: mocks.pending,
		readCheckpoint: () => mocks.checkpoint,
		saveCheckpoint: (_id: string, writes: Record<string, { input?: unknown; accepted?: boolean }>) => {
			mocks.checkpoint = writes["video-submission.json"]
		},
	}),
}))
vi.mock("../../integrations/videogen", () => ({ videoJobStatus: mocks.video, cancelVideo: mocks.cancel }))
vi.mock("../../playbooks/video-render", () => ({
	completeVideo: mocks.completeVideo,
	renderVideo: mocks.render,
	videoOrigin: (job: ToolJob) => ({
		tool: "generate_video",
		job_id: job.id,
		invocation_id: `${job.owner.runId}:${job.callId}`,
		request_sha256: invocationFingerprint(job.args),
		session_id: job.owner.sessionId ?? null,
		prompt: job.args.prompt,
		parameters: job.args.parameters,
	}),
}))
import { pollVideoJob } from "./backend"
const signal = new AbortController().signal
function job(external: ToolJob["external"]): ToolJob {
	return {
		id: "job",
		callId: "call",
		name: "action",
		args: {},
		owner: { userId: "user", runId: "run", workspace: "/tmp" },
		resources: [],
		dependencies: [],
		status: "pending",
		result: { ok: true, text: "queued", data: { accepted: true } },
		external,
		createdAt: 1,
		updatedAt: 1,
		deliveredAt: null,
	}
}
beforeEach(() => {
	vi.clearAllMocks()
	mocks.checkpoint = null
})
it("preserves the original generating tool job and session when a background video completes", async () => {
	const pending = job([{ kind: "video", id: "backend-job" }])
	pending.name = "video_render"
	pending.args = { prompt: "Clara waves.", parameters: { prompt: "Clara waves.", seed: 42 } }
	pending.owner.sessionId = "chat"
	const completed = { id: "backend-job", status: "succeeded" }
	mocks.video.mockResolvedValue(completed)
	mocks.completeVideo.mockResolvedValue({ ok: true, text: "Saved" })
	expect(await pollVideoJob(pending, signal)).toMatchObject({ ok: true })
	expect(mocks.completeVideo).toHaveBeenCalledWith(
		completed,
		{
			tool: "generate_video",
			job_id: "job",
			invocation_id: "run:call",
			request_sha256: invocationFingerprint(pending.args),
			session_id: "chat",
			prompt: "Clara waves.",
			parameters: { prompt: "Clara waves.", seed: 42 },
		},
		signal,
	)
})
it("durably saves worker completion before publishing and reuses it during storage recovery", async () => {
	const pending = job([{ kind: "video", id: "backend-job" }])
	const receipt = { id: "backend-job", status: "succeeded" }
	mocks.video.mockResolvedValue(receipt)
	mocks.completeVideo
		.mockRejectedValueOnce(new Error("storage unavailable"))
		.mockResolvedValueOnce({ ok: true, text: "Saved" })
	await expect(pollVideoJob(pending, signal)).rejects.toThrow("storage unavailable")
	const [id, external] = mocks.pending.mock.calls[0] as [string, ToolJob["external"]]
	expect(id).toBe(pending.id)
	expect(external[0].metadata?.receipt).toEqual(receipt)
	expect(mocks.pending.mock.invocationCallOrder[0]).toBeLessThan(mocks.completeVideo.mock.invocationCallOrder[0])
	mocks.video.mockClear()
	expect(await pollVideoJob({ ...pending, external }, signal)).toMatchObject({ ok: true })
	expect(mocks.video).not.toHaveBeenCalled()
	expect(mocks.render).not.toHaveBeenCalled()
})
it("resumes an unaccepted frozen submission when the backend has no job yet", async () => {
	const pending = job([{ kind: "video", id: "backend-job" }])
	mocks.video.mockResolvedValue(null)
	mocks.render.mockResolvedValue({ ok: true, text: "Watching the same ID" })
	expect(await pollVideoJob(pending, signal)).toBeNull()
	expect(mocks.render).toHaveBeenCalledExactlyOnceWith(pending, signal)
	expect(mocks.completeVideo).not.toHaveBeenCalled()
	mocks.render.mockResolvedValue({ ok: false, text: "Accepted job missing", data: { outcomeUnknown: true } })
	expect(await pollVideoJob(pending, signal)).toMatchObject({ ok: false, data: { outcomeUnknown: true } })
})

it("drops frozen source bytes once an uncertain submission is observed as accepted", async () => {
	const pending = job([{ kind: "video", id: "backend-job" }])
	mocks.checkpoint = { input: { source: "frozen bytes" } }
	mocks.video.mockResolvedValue({ id: "backend-job", status: "running" })
	expect(await pollVideoJob(pending, signal)).toBeNull()
	expect(mocks.checkpoint).toEqual({ accepted: true })
	expect(mocks.render).not.toHaveBeenCalled()
})
