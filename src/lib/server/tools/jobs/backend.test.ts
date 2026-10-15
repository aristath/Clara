import { beforeEach, afterEach, expect, it, vi } from "vitest"
import type { ToolJob } from "./store"
const mocks = vi.hoisted(() => ({
	status: vi.fn(),
	cancel: vi.fn(),
	process: vi.fn(),
	call: vi.fn(),
	video: vi.fn(),
	completeVideo: vi.fn(),
}))
vi.mock("../../integrations/videogen", () => ({ videoJobStatus: mocks.video, cancelVideo: mocks.cancel }))
vi.mock("../videos", () => ({ completeVideo: mocks.completeVideo, videoTools: [] }))
vi.mock("../../phone-device/commands", () => ({
	phoneDeviceCommandStatus: mocks.status,
	cancelPhoneDeviceCommand: mocks.cancel,
}))
vi.mock("../../integrations/himalaya", () => ({
	himalayaProcessStatus: mocks.process,
	himalayaProcessCancel: mocks.cancel,
}))
vi.mock("../../integrations/mcp", () => ({
	getResolvedMcpTools: () => [{ name: "mcp__sentinel__task_run_get", rawToolName: "task_run_get", handle: {} }],
	callMCPToolByRawName: mocks.call,
}))
vi.mock("../../integrations/mcp-pool", () => ({
	acquireMcpPool: () => Promise.resolve({ handles: () => [], release: () => Promise.resolve() }),
}))
vi.mock("../../core/settings", () => ({ loadSettings: () => Promise.resolve({ mcpServers: [] }) }))
vi.mock("../../core/workspace", () => ({ expandSettings: (v: unknown) => v }))
import { pollExternalJobs } from "./backend"
const signal = new AbortController().signal
function job(external: ToolJob["external"]): ToolJob {
	return {
		id: "job",
		callId: "call",
		name: "action",
		args: {},
		mode: "async",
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
beforeEach(() => vi.clearAllMocks())
it("preserves the original generating tool job and session when a background video completes", async () => {
	const pending = job([{ kind: "video", id: "backend-job" }])
	pending.name = "generate_clara_animation"
	pending.args = { prompt: "Clara waves.", seed: 42 }
	pending.owner.sessionId = "chat"
	const completed = { id: "backend-job", status: "succeeded" }
	mocks.video.mockResolvedValue(completed)
	mocks.completeVideo.mockResolvedValue({ ok: true, text: "Saved" })
	expect(await pollExternalJobs(pending, signal)).toMatchObject({ ok: true })
	expect(mocks.completeVideo).toHaveBeenCalledWith(completed, {
		tool: "generate_clara_animation",
		job_id: "job",
		session_id: "chat",
		prompt: "Clara waves.",
		parameters: { prompt: "Clara waves.", seed: 42 },
	})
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
	mocks.status.mockImplementation(() => {
		throw new Error("database temporarily busy")
	})
	expect(await pollExternalJobs(job([{ kind: "phone", id: "command" }]), signal)).toBeNull()
})
it("reports missing external handles as uncertain instead of retrying the action", async () => {
	mocks.status.mockReturnValue(null)
	expect(await pollExternalJobs(job([{ kind: "phone", id: "command" }]), signal)).toMatchObject({
		ok: false,
		data: { outcomeUnknown: true },
	})
})

// Use temporary file stores and the mocked transports above; no phone receives a command.
import { testPhoneNotificationStore } from "../../phone-notifications/test-support"
import { closeIncomingNotificationFiles } from "../../phone-notifications/files"
import { __setPhoneNotificationStoreForTests } from "../../phone-notifications/persistence"
import { upsertPhoneNotification } from "../../phone-notifications/store"
import { queuePhoneNotificationCommand } from "../../phone-notifications/commands"
import { cancelExternalJobs } from "./backend"
afterEach(() => {
	closeIncomingNotificationFiles()
	__setPhoneNotificationStoreForTests(null)
})
it("polls and cancels file-backed notification actions without reporting queued work as executed", async () => {
	const store = testPhoneNotificationStore(),
		id = "8eb4de64-8725-4d4b-8855-0ea8f96c7921",
		device = "device-a-public-key"
	upsertPhoneNotification(
		{
			id,
			lifecycle: "posted",
			packageName: "org.example.chat",
			appName: "Chat",
			clearable: true,
			postedAt: 1000,
			observedAt: 1100,
		},
		device,
		store,
	)
	const command = queuePhoneNotificationCommand({ notificationId: id, action: "dismiss" }, Date.now(), store),
		pending = job([{ kind: "phone_notification", id: command.id }])
	expect(await pollExternalJobs(pending, signal)).toBeNull()
	await cancelExternalJobs(pending)
	expect(await pollExternalJobs(pending, signal)).toMatchObject({
		ok: false,
		data: { command: { id: command.id, status: "denied", completed_by: "core:tool_job_cancel" } },
	})
	expect(store.command(command.id)?.result_json).toContain("Cancelled before execution.")
})
