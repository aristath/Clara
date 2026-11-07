import { corruptJobPayloads } from "./test-support"
import { readFileSync } from "node:fs"
import { getToolJobStore } from "./runtime-store"
import { testCoreOwnerDiagnostic } from "../../../../server/test-core-owner"
import { resetTestChatFiles } from "../../chat/file-test-support"
import { fixtureRunRecord } from "../../chat/file-test-support"

import { fixtureQueueRecord } from "../../chat/file-test-support"
import { fixtureAllRows } from "../../chat/file-test-support"
import { chatStore } from "../../chat/file-store"
import { fixtureSession, fixtureMessage } from "../../chat/file-test-support"
import { beforeEach, afterEach, expect, it, vi } from "vitest"
import { normalizeContent, serializeContent } from "@clara/shared"
import { currentUserId } from "../../core/users"
import type { ToolResult } from "../types"
const mocks = vi.hoisted(() => ({
	execute: vi.fn(),
	active: false,
	start: vi.fn(),
	getAsset: vi.fn(),
	run: vi.fn(),
}))
vi.mock("../../playbooks/image-render", () => ({ renderImage: mocks.execute }))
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
let owner: {
	userId: string
	sessionId: string
	runId: string
	messageId: number
	workspace: string
}
let resolve!: (result: ToolResult) => void
beforeEach(async () => {
	resetTestChatFiles(chatStore())
	mocks.run.mockReturnValue(null)
	vi.clearAllMocks()
	mocks.active = false
	resolve = () => undefined
	fixtureSession(chatStore(), "chat", "chat", 1, 1, null)
	const messageId = Number(
		fixtureMessage(
			chatStore(),
			"chat",
			"assistant",
			serializeContent({
				version: 2,
				parts: [{ type: "tool_call", id: "call", name: "image_render", args: {} }],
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
	resolve?.({ ok: true, text: "Settled during test cleanup" })
	await service.stopToolJobs()
	vi.restoreAllMocks()
})
async function settle() {
	await vi.waitFor(() => expect(mocks.execute).toHaveBeenCalledOnce(), { timeout: 5000 })
}
it("continues healthy failure delivery when damaged checkpoints defer cleanup", async () => {
	getToolJobStore()
	const id = `checkpoint:${"0".repeat(64)}`
	chatStore().update("chat", (chat) => {
		;((chat.state ??= {}).checkpoints ??= {})[id] = false
	})
	const saved = readFileSync(chatStore().path("chat"), "utf8")
	const events = await import("../../chat/tool-job-failures")
	const delivered = vi.spyOn(events, "dispatchToolFailures")
	try {
		service.startToolJobs()
		await vi.waitFor(() => expect(delivered).toHaveBeenCalled())
		expect(testCoreOwnerDiagnostic()).toContain("Tool checkpoint cleanup deferred; saved work preserved:")
		expect(readFileSync(chatStore().path("chat"), "utf8")).toBe(saved)
	} finally {
		delivered.mockRestore()
	}
})
it("closes admission during shutdown while retaining an uninterruptible completed result", async () => {
	const { RuntimeShutdownError } = await import("../../core/shutdown")
	const job = await service.enqueueToolJob({
		name: "image_render",
		args: {},
		callId: "closing",
		owner,
		resources: [],
		dependencies: [],
	})
	await vi.waitFor(() => expect(mocks.execute).toHaveBeenCalledOnce(), { timeout: 5000 })
	const store = getToolJobStore()
	const stopping = service.stopToolJobs()
	await expect(
		service.enqueueToolJob({
			name: "image_render",
			args: {},
			callId: "late",
			owner,
			resources: [],
			dependencies: [],
		}),
	).rejects.toBeInstanceOf(RuntimeShutdownError)
	resolve({ ok: true, text: "completed during shutdown" })
	await stopping
	expect(store.get(job.id)).toMatchObject({ status: "succeeded", result: { text: "completed during shutdown" } })
	expect(mocks.execute).toHaveBeenCalledOnce()
})
async function dispatch() {
	return service.dispatchToolJob({
		name: "image_render",
		args: { prompt: "sky" },
		callId: "call",
		owner,
		resources: [],
		dependencies: [],
	})
}
it.each([
	["image", "image/png"],
	["video", "video/mp4"],
])("attaches a completed %s to the original message exactly once", async (type, mimeType) => {
	const waiting = dispatch()
	await vi.waitFor(() => expect(mocks.execute).toHaveBeenCalledOnce(), { timeout: 5000 })
	const id = getToolJobStore().listMetadata()[0].id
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
	const store = getToolJobStore()
	await waiting
	await vi.waitFor(() => {
		expect(store.files.get(id)?.archived).toBe(true)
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
	expect(parts.filter((p) => p.type === "tool_result" && p.id.startsWith("job-result:"))).toHaveLength(0)
	await new Promise((done) => setTimeout(done, 300))
	const delivered = fixtureAllRows(chatStore())
		.filter((row) => row.id === owner.messageId)
		.map(({ content }) => ({ content }))
		.at(0) as {
		content: string
	}
	expect(normalizeContent(delivered.content).parts.filter((part) => part.type === type)).toHaveLength(2)
	expect(mocks.execute).toHaveBeenCalledOnce()
	expect(store.failures()).toEqual([])
	const { dispatchToolFailures } = await import("../../chat/tool-job-failures")
	await dispatchToolFailures()
	expect(mocks.start).not.toHaveBeenCalled()
})
it("returns real data for wait rather than treating acceptance as the result", async () => {
	let finished = false
	const promise = dispatch().then((result) => {
		finished = true
		return result
	})
	await settle()
	expect(finished).toBe(false)
	resolve({ ok: true, text: "Generated", data: { asset_id: "actual-image" } })
	expect((await promise).data?.asset_id).toBe("actual-image")
})
it("recovers an interrupted failure without fabricating a user message and consumes it once", async () => {
	const waiting = dispatch()
	await vi.waitFor(() => expect(mocks.execute).toHaveBeenCalledOnce(), { timeout: 5000 })
	fixtureRunRecord(chatStore(), owner.runId, "Interrupted", "chat", "interrupted", 1, 1)
	// Establish an active run before failure publication can dispatch a continuation.
	mocks.active = true
	resolve({ ok: false, text: "GPU worker failed" })
	await waiting
	await vi.waitFor(() => {
		expect(getToolJobStore().failures()).toHaveLength(1)
	})
	const events = await import("../../chat/tool-job-failures")
	await events.dispatchToolFailures()
	expect(mocks.start).not.toHaveBeenCalled()
	mocks.active = false
	await events.dispatchToolFailures()
	expect(mocks.start).toHaveBeenCalledWith(expect.objectContaining({ sessionId: "chat", messages: [] }))
	const consumed = events.takeToolJobFailures({ id: "continuation", sessionId: "chat" } as Parameters<
		typeof events.takeToolJobFailures
	>[0])
	expect(consumed.messages[0]).toMatchObject({
		role: "system",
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
	const promise = dispatch()
	await settle()
	fixtureRunRecord(chatStore(), owner.runId, "Tool wait", "chat", "interrupted", Date.now(), Date.now())
	resolve({ ok: true, text: "Restored result", data: { value: 42 } })
	await promise
	const store = getToolJobStore()
	await vi.waitFor(() => {
		expect(store.failures()).toHaveLength(1)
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
	expect(store.failures()[0]?.kind).toBe("resume")
	await new Promise((done) => setTimeout(done, 300))
	expect(store.failures()).toHaveLength(1)
})
it("does not enqueue a second resume when queue recovery already supplied the wait result", async () => {
	const waiting = dispatch()
	await settle()
	const store = getToolJobStore()
	const job = store.list()[0]
	fixtureRunRecord(chatStore(), owner.runId, "Original", "chat", "interrupted", 1, 1)
	fixtureQueueRecord({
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
	await vi.waitFor(() => {
		expect(store.files.get(job.id)?.archived).toBe(true)
	})
	expect(store.failures()).toEqual([])
})
it("retains the originating agent, skill and generation options for an idle failure", async () => {
	const options = { agentId: "chosen-agent", skillId: "chosen-skill", temperature: 0.65, maxTokens: 2048 }
	const waiting = service.dispatchToolJob({
		name: "image_render",
		args: { prompt: "sky" },
		callId: "call",
		owner: { ...owner, continuation: options },
		resources: [],
		dependencies: [],
	})
	await vi.waitFor(() => expect(mocks.execute).toHaveBeenCalledOnce(), { timeout: 5000 })
	fixtureRunRecord(chatStore(), owner.runId, "Interrupted", "chat", "interrupted", 1, 1)
	resolve({ ok: false, text: "Worker failed" })
	await waiting
	await vi.waitFor(() => {
		expect(getToolJobStore().failures()).toHaveLength(1)
	})
	const events = await import("../../chat/tool-job-failures")
	await events.dispatchToolFailures()
	expect(mocks.start).toHaveBeenCalledWith(expect.objectContaining({ ...options, sessionId: "chat", messages: [] }))
})
it("dispatches orphaned results with different agent options as separate continuations", async () => {
	const store = getToolJobStore()
	const first = store.create({
		name: "action",
		args: {},
		callId: "one",
		owner: { ...owner, continuation: { agentId: "first" } },
		resources: [],
		dependencies: [],
	})
	const second = store.create({
		name: "action",
		args: {},
		callId: "two",
		owner: { ...owner, continuation: { agentId: "second" } },
		resources: [],
		dependencies: [],
	})
	store.finish(first.id, "failed", { ok: false, text: "First failed" })
	store.finish(second.id, "failed", { ok: false, text: "Second failed" })
	store.enqueueResume(first.id)
	store.enqueueResume(second.id)
	const events = await import("../../chat/tool-job-failures")
	await events.dispatchToolFailures()
	const options = mocks.start.mock.calls[0][0] as {
		toolFailureIds: number[]
	}
	const consumed = events.takeToolJobFailures(
		{ id: "continuation", sessionId: "chat" } as Parameters<typeof events.takeToolJobFailures>[0],
		options.toolFailureIds,
	)
	expect(consumed.ids).toHaveLength(1)
	expect(consumed.messages[0].content).toContain("First failed")
	expect(consumed.messages[0].content).not.toContain("Second failed")
	events.acknowledgeToolJobFailures(consumed.ids, "continuation")
	mocks.active = false
	await events.dispatchToolFailures()
	expect(mocks.start).toHaveBeenLastCalledWith(expect.objectContaining({ agentId: "second" }))
})
it("defers delivery without loading result bodies and skips bodies already projected", async () => {
	const store = getToolJobStore()
	const job = store.create({
		name: "action",
		args: {},
		callId: "call",
		owner,
		resources: [],
		dependencies: [],
	})
	store.finish(job.id, "succeeded", { ok: true, text: "Saved body" })
	corruptJobPayloads(getToolJobStore(), job.id, ["result"])
	const { deliverToolJob } = await import("../../chat/tool-job-delivery")
	mocks.run.mockReturnValue({ status: "running" })
	expect(await deliverToolJob(store.getMetadata(job.id)!)).toBe(false)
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
	expect(await deliverToolJob(store.getMetadata(job.id)!)).toBe(true)
	store.markDelivered(job.id)
})
it("cancels a run without loading already-delivered results from history", async () => {
	const store = getToolJobStore()
	const old = store.create({
		name: "action",
		args: {},
		callId: "old",
		owner,
		resources: [],
		dependencies: [],
	})
	store.finish(old.id, "succeeded", { ok: true, text: "Historical output" })
	store.markDelivered(old.id)
	const job = store.create({
		name: "action",
		args: {},
		callId: "new",
		owner,
		resources: [],
		dependencies: [],
	})
	await service.cancelRunToolJobs(owner.runId)
	expect(store.getMetadata(job.id)?.status).toBe("cancelled")
	expect(store.files.get(old.id)?.archived).toBe(true)
})
