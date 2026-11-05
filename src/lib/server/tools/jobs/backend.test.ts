import { beforeEach, expect, it, vi } from "vitest"
import { invocationFingerprint } from "./invocation"
import type { ToolJob } from "./store"
const mocks = vi.hoisted(() => ({
	status: vi.fn(),
	cancel: vi.fn(),
	call: vi.fn(),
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
vi.mock("../../integrations/mcp", () => ({
	getResolvedMcpTools: () => [{ name: "mcp__sentinel__task_run_get", rawToolName: "task_run_get", handle: {} }],
	callMCPToolByRawName: mocks.call,
}))
vi.mock("../../integrations/mcp-pool", () => ({
	acquireMcpPool: () => Promise.resolve({ handles: () => [], release: () => Promise.resolve() }),
}))
vi.mock("../../core/settings", () => ({
	loadSettings: () => Promise.resolve({ mcpServers: [] }),
	loadDeviceSettings: () => ({}),
}))
vi.mock("../../core/workspace", () => ({ expandSettings: (v: unknown) => v }))
import { executeDetachedTool, pollExternalJobs } from "./backend"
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
	expect(await pollExternalJobs(pending, signal)).toMatchObject({ ok: true })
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
it("waits for every accepted batch item and retains partial successes and failures", async () => {
	mocks.call.mockImplementation((_handle: unknown, _name: unknown, args: { run_id: string }) =>
		Promise.resolve(
			JSON.stringify({
				id: args.run_id,
				status: args.run_id === "bad" ? "error" : "running",
				error: args.run_id === "bad" ? "failed" : null,
			}),
		),
	)
	const batch = job([
		{ kind: "sentinel_run", id: "bad" },
		{ kind: "sentinel_run", id: "good" },
	])
	expect(await pollExternalJobs(batch, signal)).toBeNull()
	expect(mocks.call).toHaveBeenCalledTimes(2)
	mocks.call.mockImplementation((_handle: unknown, _name: unknown, args: { run_id: string }) =>
		Promise.resolve(JSON.stringify({ id: args.run_id, status: args.run_id === "bad" ? "error" : "done" })),
	)
	const result = await pollExternalJobs(batch, signal)
	expect(result).toMatchObject({
		ok: false,
		data: {
			partialOutcome: true,
			accepted: true,
			outcomes: [
				{ id: "bad", status: "error" },
				{ id: "good", status: "done" },
			],
		},
	})
})
it("keeps an accepted action pending when observation temporarily fails", async () => {
	mocks.call.mockImplementation(() => {
		throw new Error("database temporarily busy")
	})
	expect(await pollExternalJobs(job([{ kind: "sentinel_run", id: "command" }]), signal)).toBeNull()
})
it("reports missing external handles as uncertain instead of retrying the action", async () => {
	mocks.call.mockImplementation(() => {
		throw new Error("run not found")
	})
	expect(await pollExternalJobs(job([{ kind: "sentinel_run", id: "command" }]), signal)).toMatchObject({
		ok: false,
		data: { outcomeUnknown: true },
	})
})

it("never sends saved handles from an unavailable provider to another provider", async () => {
	const saved = job([{ kind: "unavailable_provider" as ToolJob["external"][number]["kind"], id: "saved" }])
	expect(await pollExternalJobs(saved, signal)).toMatchObject({ ok: false, data: { outcomeUnknown: true } })
	expect(mocks.call).not.toHaveBeenCalled()
})

it("durably saves worker completion before publishing and reuses it during storage recovery", async () => {
	const pending = job([{ kind: "video", id: "backend-job" }])
	const receipt = { id: "backend-job", status: "succeeded" }
	mocks.video.mockResolvedValue(receipt)
	mocks.completeVideo
		.mockRejectedValueOnce(new Error("storage unavailable"))
		.mockResolvedValueOnce({ ok: true, text: "Saved" })
	await expect(pollExternalJobs(pending, signal)).rejects.toThrow("storage unavailable")
	const [id, external] = mocks.pending.mock.calls[0] as [string, ToolJob["external"]]
	expect(id).toBe(pending.id)
	expect(external[0].metadata?.receipt).toEqual(receipt)
	expect(mocks.pending.mock.invocationCallOrder[0]).toBeLessThan(mocks.completeVideo.mock.invocationCallOrder[0])
	mocks.video.mockClear()
	expect(await pollExternalJobs({ ...pending, external }, signal)).toMatchObject({ ok: true })
	expect(mocks.video).not.toHaveBeenCalled()
	expect(mocks.render).not.toHaveBeenCalled()
})
it("resumes an unaccepted frozen submission when the backend has no job yet", async () => {
	const pending = job([{ kind: "video", id: "backend-job" }])
	mocks.video.mockResolvedValue(null)
	mocks.render.mockResolvedValue({ ok: true, text: "Watching the same ID" })
	expect(await pollExternalJobs(pending, signal)).toBeNull()
	expect(mocks.render).toHaveBeenCalledExactlyOnceWith(pending, signal)
	expect(mocks.completeVideo).not.toHaveBeenCalled()
	mocks.render.mockResolvedValue({ ok: false, text: "Accepted job missing", data: { outcomeUnknown: true } })
	expect(await pollExternalJobs(pending, signal)).toMatchObject({ ok: false, data: { outcomeUnknown: true } })
})

it("drops frozen source bytes once an uncertain submission is observed as accepted", async () => {
	const pending = job([{ kind: "video", id: "backend-job" }])
	mocks.checkpoint = { input: { source: "frozen bytes" } }
	mocks.video.mockResolvedValue({ id: "backend-job", status: "running" })
	expect(await pollExternalJobs(pending, signal)).toBeNull()
	expect(mocks.checkpoint).toEqual({ accepted: true })
	expect(mocks.render).not.toHaveBeenCalled()
})

it("forwards the same invocation identity when executing a recovered MCP job", async () => {
	const saved = job([])
	saved.name = "mcp__sentinel__task_run_get"
	saved.args = { run_id: "external" }
	mocks.call.mockResolvedValue("done")
	await executeDetachedTool(saved, signal)
	expect(mocks.call).toHaveBeenLastCalledWith({}, "task_run_get", saved.args, saved.name, signal, "run:call")
})
