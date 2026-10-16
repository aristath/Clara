import { corruptJobPayloads } from "./test-support"
import { getToolJobStore } from "./runtime-store"
import { resetTestChatFiles } from "../../chat/file-test-support"
import { fixtureRunRecord } from "../../chat/file-test-support"
import { createQueueRecord } from "../../chat/queue-store"

import { fixtureAllRows } from "../../chat/file-test-support"

import { chatStore } from "../../chat/file-store"
import { fixtureSession, fixtureMessage } from "../../chat/file-test-support"
import { beforeEach, afterEach, expect, it, vi } from "vitest"
import { normalizeContent, serializeContent } from "@clara/shared"
import { currentUserId } from "../../core/users"
import type { ToolResult } from "../types"
import { GoalStore } from "../../chat/goals"
type Sessions = ReturnType<typeof import("../../core/user-db").createUserStateDb>
const mocks = vi.hoisted(() => ({
	handle: null as unknown as Sessions,
	execute: vi.fn(),
	active: false,
	start: vi.fn(),
	getAsset: vi.fn(),
	run: vi.fn(),
}))
vi.mock("../../core/user-db", async (original) => ({
	...(await original<typeof import("../../core/user-db")>()),
	getUserStateHandle: () => mocks.handle,
}))
vi.mock("../../core/users", async (original) => ({
	...(await original<typeof import("../../core/users")>()),
	loadProfiles: () => Promise.resolve([]),
}))
vi.mock("./backend", () => ({ executeDetachedTool: mocks.execute }))
vi.mock("../../chat/run-state", () => ({ getChatRun: mocks.run }))
vi.mock("../../chat/runner", () => ({ hasRunningChatRun: () => mocks.active, startPersistentChatRun: mocks.start }))
vi.mock("../../chat/sessions", () => ({
	getChatSession: (id: string) => chatStore().session(id),
	chatSessionIsLocked: () => false,
}))
vi.mock("../../chat/assets", () => ({ getAsset: mocks.getAsset }))
vi.mock("../../chat/tool-result-files", () => ({
	materializeToolResult: (i: { result: string }) => ({ contextResult: i.result }),
}))
let service: typeof import("./service")
let owner: { userId: string; sessionId: string; runId: string; messageId: number; workspace: string }
let resolve!: (result: ToolResult) => void
beforeEach(async () => {
	resetTestChatFiles(chatStore())
	mocks.run.mockReturnValue(null)
	vi.resetModules()
	vi.clearAllMocks()
	mocks.active = false
	const { createUserStateDb } = await import("../../core/user-db")
	mocks.handle = createUserStateDb(":memory:")
	fixtureSession(chatStore(), "chat", "chat", 1, 1, null)
	const messageId = Number(
		fixtureMessage(
			chatStore(),
			"chat",
			"assistant",
			serializeContent({
				version: 2,
				parts: [{ type: "tool_call", id: "call", name: "generate_image", args: {} }],
			}),
			Date.now(),
		),
	)
	owner = { userId: currentUserId(), sessionId: "chat", runId: "origin", messageId, workspace: "/tmp" }
	mocks.execute.mockImplementation(
		() =>
			new Promise<ToolResult>((done) => {
				resolve = done
			}),
	)
	mocks.start.mockImplementation(() => {
		mocks.active = true
		return { completion: Promise.resolve() }
	})
	service = await import("./service")
})
afterEach(async () => {
	await service.stopToolJobs()
	mocks.handle.db.close()
})
async function settle() {
	await new Promise((done) => setTimeout(done, 0))
}

it.each(["memory_record", "memory_query", "memory_vocabulary", "memory_graph"])(
	"rejects direct async admission for %s before creating a job",
	async (name) => {
		await expect(
			service.dispatchToolJob({
				name,
				args: {},
				callId: "memory",
				mode: "async",
				owner,
				resources: [],
				dependencies: [],
			}),
		).rejects.toThrow("requires wait execution")
		expect(service.getToolJobExecutor().store.list()).toEqual([])
		expect(mocks.execute).not.toHaveBeenCalled()
	},
)

it("waits for a memory operation to finish and returns its result instead of an accepted receipt", async () => {
	let completed = false
	const waiting = service
		.dispatchToolJob({
			name: "memory_record",
			args: { action: "create", record: { title: "A memory" } },
			callId: "memory",
			mode: "wait",
			owner,
			resources: [],
			dependencies: [],
		})
		.then((result) => {
			completed = true
			return result
		})
	await vi.waitFor(() => expect(mocks.execute).toHaveBeenCalledOnce())
	expect(completed).toBe(false)
	resolve({ ok: true, text: "Memory saved.", data: { id: "saved-memory" } })
	const result = await waiting
	expect(result).toMatchObject({ ok: true, text: "Memory saved.", data: { id: "saved-memory" } })
	expect(result.execution).toBeUndefined()
	expect(service.getToolJobExecutor().store.list()[0].status).toBe("succeeded")
})

it("holds goal-owned queued work while paused and starts the same job after resume", async () => {
	const goals = new GoalStore(getToolJobStore())
	const goal = goals.create("chat", "Task", "Verified")
	goals.update("chat", goal.id, { status: "paused", progress: "User paused" })
	const executor = service.getToolJobExecutor()
	const job = executor.store.create({
		name: "generate_image",
		args: {},
		callId: "paused-image",
		mode: "async",
		owner: { ...owner, goalId: goal.id },
		resources: [],
		dependencies: [],
	})
	await executor.tick()
	await settle()
	expect(executor.store.get(job.id)?.status).toBe("queued")
	expect(mocks.execute).not.toHaveBeenCalled()
	goals.update("chat", goal.id, { status: "active" })
	await executor.tick()
	await settle()
	expect(mocks.execute).toHaveBeenCalledOnce()
	resolve({ ok: true, text: "Ready" })
	await vi.waitFor(() => expect(executor.store.get(job.id)?.status).toBe("succeeded"))
})

it("never executes an accepted wait override after its goal has closed", async () => {
	const goals = new GoalStore(getToolJobStore())
	const goal = goals.create("chat", "Task", "Verified")
	goals.update("chat", goal.id, { status: "cancelled" })
	const execute = vi.fn(() => Promise.resolve({ ok: true, text: "Must not execute" }))
	const result = await service.dispatchToolJob({
		name: "run_shell",
		args: {},
		callId: "closed-override",
		mode: "wait",
		owner: { ...owner, goalId: goal.id },
		resources: [],
		dependencies: [],
		execute,
	})
	expect(result.ok).toBe(false)
	expect(result.data).toMatchObject({ cancelled: true })
	expect(execute).not.toHaveBeenCalled()
})

it.each(["waiting", "paused", "blocked", "cancelled"] as const)(
	"never lets the failure outbox wake a %s goal independently",
	async (status) => {
		const goals = new GoalStore(getToolJobStore())
		const goal = goals.create("chat", "Task", "Verified")
		const executor = service.getToolJobExecutor()
		const job = executor.store.create({
			name: "generate_image",
			args: {},
			callId: "failure-image",
			mode: "async",
			owner: { ...owner, goalId: goal.id },
			resources: [],
			dependencies: [],
		})
		goals.update("chat", goal.id, status === "waiting" ? { status, job_ids: [job.id] } : { status })
		executor.store.finish(job.id, "failed", { ok: false, text: "Failed" })
		const events = await import("../../chat/tool-job-failures")
		events.dispatchToolFailures()
		expect(mocks.start).not.toHaveBeenCalled()
		if (status === "cancelled") expect(executor.store.failures("chat")).toEqual([])
	},
)
function persistAcknowledgement(result: ToolResult) {
	const stored = fixtureAllRows(chatStore())
		.filter((row) => row.id === owner.messageId)
		.map(({ content }) => ({ content }))
		.at(0) as {
		content: string
	}
	const content = normalizeContent(stored.content)
	content.parts.push({
		type: "tool_result",
		id: "call",
		name: "generate_image",
		result: `${result.text}\n${JSON.stringify(result.data)}`,
	})
	chatStore().updateMessage(
		chatStore().findMessage(owner.messageId)!.chat.metadata.id,
		owner.messageId,
		(message) => {
			message.content = normalizeContent(serializeContent(content))
		},
	)
}
async function dispatch(mode: "async" | "wait" = "async") {
	return service.dispatchToolJob({
		name: "generate_image",
		args: { prompt: "sky" },
		callId: "call",
		mode,
		owner,
		resources: [],
		dependencies: [],
	})
}

it.each([
	["image", "image/png"],
	["video", "video/mp4"],
])("attaches a completed %s to the original message exactly once", async (type, mimeType) => {
	const ack = await dispatch()
	expect(ack.execution?.status).toBe("accepted")
	persistAcknowledgement(ack)
	await settle()
	mocks.getAsset.mockReturnValue({
		id: "image",
		filename: "image.png",
		mimeType,
		url: "/api/assets/image",
	})
	const prior = fixtureAllRows(chatStore())
		.filter((row) => row.id === owner.messageId)
		.map(({ content }) => ({ content }))
		.at(0) as {
		content: string
	}
	const priorContent = normalizeContent(prior.content)
	priorContent.parts.push({
		type: type as "image" | "video",
		assetId: "image",
		filename: "image.png",
		mimeType,
		url: "/api/assets/image",
	})
	chatStore().updateMessage(
		chatStore().findMessage(owner.messageId)!.chat.metadata.id,
		owner.messageId,
		(message) => {
			message.content = normalizeContent(serializeContent(priorContent))
		},
	)
	resolve({ ok: true, text: "Image generated.", attachments: [{ assetId: "image", filename: "message-label.png" }] })
	const executor = service.getToolJobExecutor()
	await executor.wait(String(ack.data?.job_id))
	await vi.waitFor(async () => {
		await executor.tick()
		expect(executor.store.get(String(ack.data?.job_id))?.deliveredAt).not.toBeNull()
	})
	const row = fixtureAllRows(chatStore())
		.filter((row) => row.id === owner.messageId)
		.map(({ content }) => ({ content }))
		.at(0) as {
		content: string
	}
	const parts = normalizeContent(row.content).parts
	expect(parts).toContainEqual(expect.objectContaining({ type, assetId: "image", filename: "message-label.png" }))
	expect(parts.filter((part) => part.type === type)).toHaveLength(2)
	expect(parts.filter((p) => p.type === "tool_result" && p.id === "call")).toHaveLength(1)
	expect(parts.filter((p) => p.type === "tool_result" && p.id.startsWith("job-result:"))).toHaveLength(1)
	await executor.tick()
	const delivered = fixtureAllRows(chatStore())
		.filter((row) => row.id === owner.messageId)
		.map(({ content }) => ({ content }))
		.at(0) as {
		content: string
	}
	expect(normalizeContent(delivered.content).parts.filter((part) => part.type === type)).toHaveLength(2)
	expect(mocks.execute).toHaveBeenCalledOnce()
	expect(executor.store.failures()).toEqual([])
	const { dispatchToolFailures } = await import("../../chat/tool-job-failures")
	dispatchToolFailures()
	expect(mocks.start).not.toHaveBeenCalled()
})

it("returns real data for wait rather than treating acceptance as the result", async () => {
	let finished = false
	const promise = dispatch("wait").then((result) => {
		finished = true
		return result
	})
	await settle()
	expect(finished).toBe(false)
	resolve({ ok: true, text: "Generated", data: { asset_id: "actual-image" } })
	expect((await promise).data?.asset_id).toBe("actual-image")
})

it("routes an idle failure without fabricating a user message and lets an active run consume it once", async () => {
	const ack = await dispatch()
	persistAcknowledgement(ack)
	await settle()
	resolve({ ok: false, text: "GPU worker failed" })
	await service.getToolJobExecutor().wait(String(ack.data?.job_id))
	const events = await import("../../chat/tool-job-failures")
	mocks.active = true
	events.dispatchToolFailures()
	expect(mocks.start).not.toHaveBeenCalled()
	mocks.active = false
	events.dispatchToolFailures()
	expect(mocks.start).toHaveBeenCalledWith(expect.objectContaining({ sessionId: "chat", messages: [] }))
	const consumed = events.takeToolJobFailures({ id: "continuation", sessionId: "chat" } as Parameters<
		typeof events.takeToolJobFailures
	>[0])
	expect(consumed.messages[0]).toMatchObject({
		role: "assistant",
		content: expect.stringContaining("GPU worker failed") as unknown,
	})
	expect(
		events.takeToolJobFailures({ id: "duplicate", sessionId: "chat" } as Parameters<
			typeof events.takeToolJobFailures
		>[0]).ids,
	).toEqual([])
	events.acknowledgeToolJobFailures(consumed.ids, "continuation")
	expect({ n: fixtureAllRows(chatStore()).filter((row) => row.role === "user").length }).toEqual({ n: 0 })
	expect(events.hasToolJobFailures("chat")).toBe(false)
})

it("restores a wait result and schedules continuation when its original run was interrupted", async () => {
	const promise = dispatch("wait")
	await settle()
	fixtureRunRecord(chatStore(), owner.runId, "Tool wait", null, "interrupted", Date.now(), Date.now())
	resolve({ ok: true, text: "Restored result", data: { value: 42 } })
	await promise
	const executor = service.getToolJobExecutor()
	await vi.waitFor(async () => {
		await executor.tick()
		expect(executor.store.failures()).toHaveLength(1)
	})
	const row = fixtureAllRows(chatStore())
		.filter((row) => row.id === owner.messageId)
		.map(({ content }) => ({ content }))
		.at(0) as {
		content: string
	}
	expect(normalizeContent(row.content).parts.filter((p) => p.type === "tool_result" && p.id === "call")).toHaveLength(
		1,
	)
	expect(executor.store.failures()[0]?.kind).toBe("resume")
	await executor.tick()
	expect(executor.store.failures()).toHaveLength(1)
})

it("does not enqueue a second resume when queue recovery already supplied the wait result", async () => {
	const waiting = dispatch("wait")
	await settle()
	const executor = service.getToolJobExecutor()
	const job = executor.store.list()[0]
	fixtureRunRecord(chatStore(), owner.runId, "Original", null, "interrupted", 1, 1)
	createQueueRecord({
		request_id: "request",
		session_id: "chat",
		content: "{}",
		options: JSON.stringify({ resumeJobIds: [job.id] }),
		status: "running",
		message_id: null,
		run_id: "resumed",
		error: null,
		created_at: 1,
	})
	resolve({ ok: true, text: "Restored result" })
	await waiting
	await vi.waitFor(async () => {
		await executor.tick()
		expect(executor.store.get(job.id)?.deliveredAt).not.toBeNull()
	})
	expect(executor.store.failures()).toEqual([])
})

it("retains the originating agent, skill and generation options for an idle failure", async () => {
	const options = { agentId: "chosen-agent", skillId: "chosen-skill", temperature: 0.65, maxTokens: 2048 }
	const ack = await service.dispatchToolJob({
		name: "generate_image",
		args: { prompt: "sky" },
		callId: "call",
		mode: "async",
		owner: { ...owner, continuation: options },
		resources: [],
		dependencies: [],
	})
	persistAcknowledgement(ack)
	await settle()
	resolve({ ok: false, text: "Worker failed" })
	await service.getToolJobExecutor().wait(String(ack.data?.job_id))
	const events = await import("../../chat/tool-job-failures")
	events.dispatchToolFailures()
	expect(mocks.start).toHaveBeenCalledWith(expect.objectContaining({ ...options, sessionId: "chat", messages: [] }))
})

it.each(["phone_device_command_status", "phone_notification_command_status"])(
	"returns a pending %s snapshot immediately in wait mode",
	async (name) => {
		mocks.execute.mockResolvedValueOnce({
			ok: true,
			text: "Pending",
			data: { command: { id: "command", status: "pending_confirmation" } },
		})
		const result = await service.dispatchToolJob({
			name,
			args: { command_id: "command" },
			callId: "status",
			mode: "wait",
			owner,
			resources: [],
			dependencies: [],
		})
		expect(result).toMatchObject({ ok: true, data: { command: { status: "pending_confirmation" } } })
		expect(service.getToolJobExecutor().store.list()[0].status).toBe("succeeded")
	},
)

it("dispatches idle failures with different agent options as separate continuations", async () => {
	const store = service.getToolJobExecutor().store
	const first = store.create({
		name: "action",
		args: {},
		callId: "one",
		mode: "async",
		owner: { ...owner, continuation: { agentId: "first" } },
		resources: [],
		dependencies: [],
	})
	const second = store.create({
		name: "action",
		args: {},
		callId: "two",
		mode: "async",
		owner: { ...owner, continuation: { agentId: "second" } },
		resources: [],
		dependencies: [],
	})
	store.finish(first.id, "failed", { ok: false, text: "First failed" })
	store.finish(second.id, "failed", { ok: false, text: "Second failed" })
	const events = await import("../../chat/tool-job-failures")
	events.dispatchToolFailures()
	const options = mocks.start.mock.calls[0][0] as { toolFailureIds: number[] }
	const consumed = events.takeToolJobFailures(
		{ id: "continuation", sessionId: "chat" } as Parameters<typeof events.takeToolJobFailures>[0],
		options.toolFailureIds,
	)
	expect(consumed.ids).toHaveLength(1)
	expect(consumed.messages[0].content).toContain("First failed")
	expect(consumed.messages[0].content).not.toContain("Second failed")
	events.acknowledgeToolJobFailures(consumed.ids, "continuation")
	mocks.active = false
	events.dispatchToolFailures()
	expect(mocks.start).toHaveBeenLastCalledWith(expect.objectContaining({ agentId: "second" }))
})

it("defers delivery without loading result bodies and skips bodies already projected", async () => {
	const executor = service.getToolJobExecutor()
	await settle()
	const job = executor.store.create({
		name: "action",
		args: {},
		mode: "wait",
		callId: "call",
		owner,
		resources: [],
		dependencies: [],
	})
	executor.store.finish(job.id, "succeeded", { ok: true, text: "Saved body" })
	corruptJobPayloads(service.getToolJobExecutor().store, job.id, ["result"])
	const { deliverToolJob } = await import("../../chat/tool-job-delivery")
	mocks.run.mockReturnValue({ status: "running" })
	expect(await deliverToolJob(executor.store.getMetadata(job.id)!)).toBe(false)
	mocks.run.mockReturnValue(null)
	chatStore().updateMessage(
		chatStore().findMessage(owner.messageId)!.chat.metadata.id,
		owner.messageId,
		(message) => {
			message.content = normalizeContent(
				serializeContent({
					version: 2,
					parts: [{ type: "tool_result", id: "call", name: "action", result: "Already projected" }],
				}),
			)
		},
	)
	expect(await deliverToolJob(executor.store.getMetadata(job.id)!)).toBe(true)
	executor.store.markDelivered(job.id)
})

it("cancels a run without loading already-delivered results from history", async () => {
	const executor = service.getToolJobExecutor()
	await settle()
	const old = executor.store.create({
		name: "action",
		args: {},
		mode: "async",
		callId: "old",
		owner,
		resources: [],
		dependencies: [],
	})
	executor.store.finish(old.id, "succeeded", { ok: true, text: "Historical output" })
	executor.store.markDelivered(old.id)
	corruptJobPayloads(service.getToolJobExecutor().store, old.id)
	const job = executor.store.create({
		name: "action",
		args: {},
		mode: "async",
		callId: "new",
		owner,
		resources: [],
		dependencies: [],
	})
	await service.cancelRunToolJobs(owner.runId)
	expect(executor.store.getMetadata(job.id)?.status).toBe("cancelled")
	expect(executor.store.getMetadata(old.id)?.status).toBe("succeeded")
})

it("allows waiting playbooks to coordinate without consuming ordinary tool worker slots", async () => {
	let finish!: () => void
	const childDone = new Promise<void>((done) => {
		finish = done
	})
	const parents = await Promise.all(
		Array.from({ length: 8 }, (_, index) =>
			service.dispatchToolJob({
				name: "run_playbook",
				args: {},
				callId: `parent-${index}`,
				mode: "async",
				owner,
				resources: [],
				dependencies: [],
				execute: async () => {
					await childDone
					return { ok: true, text: "saved" }
				},
			}),
		),
	)
	const child = await service.dispatchToolJob({
		name: "read_file",
		args: {},
		callId: "child",
		mode: "wait",
		owner,
		resources: [],
		dependencies: [],
		execute: () => {
			finish()
			return Promise.resolve({ ok: true, text: "child finished" })
		},
	})
	finish()
	expect(child.text).toBe("child finished")
	expect(child.ok).toBe(true)
	for (const parent of parents) expect((await service.waitForToolJob(parent.execution!.jobId)).ok).toBe(true)
	await settle()
})
