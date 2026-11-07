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
import { createPersistentChatRun, finishRun, type ChatRun } from "../../chat/run-state"
import { saveAssetBuffer } from "../../chat/assets"
const mocks = vi.hoisted(() => ({
	execute: vi.fn(),
	start: vi.fn(),
}))
vi.mock("../../playbooks/image-render", () => ({ renderImage: mocks.execute }))
vi.mock("../../chat/runner", () => ({ startPersistentChatRun: mocks.start }))
vi.mock("../../chat/tool-result-files", async (original) => ({
	...(await original<typeof import("../../chat/tool-result-files")>()),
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
const runs: ChatRun[] = []
async function holdRun(sessionId = "chat") {
	const run = await createPersistentChatRun(sessionId)
	runs.push(run)
	return run
}
async function finishHeldRuns() {
	for (const run of runs.splice(0)) if (run.status === "running") await finishRun(run, "done")
}
let resolve!: (result: ToolResult) => void
beforeEach(async () => {
	resetTestChatFiles(chatStore())
	vi.clearAllMocks()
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
	mocks.start.mockImplementation(async (body: { sessionId: string }) => ({
		run: await holdRun(body.sessionId),
		completion: Promise.resolve(),
	}))
	service = await import("./service")
})
afterEach(async () => {
	resolve?.({ ok: true, text: "Settled during test cleanup" })
	await service.stopToolJobs()
	await finishHeldRuns()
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
	fixtureSession(chatStore(), "healthy", "Healthy")
	const jobs = getToolJobStore()
	const job = jobs.create({
		name: "fixture",
		callId: "healthy-failure",
		args: {},
		owner: { ...owner, sessionId: "healthy", messageId: undefined },
		resources: [],
		dependencies: [],
	})
	jobs.finish(job.id, "failed", { ok: false, text: "Healthy failure remains runnable" })
	service.startToolJobs()
	await vi.waitFor(() =>
		expect(mocks.start).toHaveBeenCalledWith(expect.objectContaining({ sessionId: "healthy", messages: [] })),
	)
	expect(testCoreOwnerDiagnostic()).toContain("Tool checkpoint cleanup deferred; saved work preserved:")
	expect(readFileSync(chatStore().path("chat"), "utf8")).toBe(saved)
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
	const asset = await saveAssetBuffer(Buffer.from("Stored attachment"), {
		id: type,
		filename: type + ".bin",
		mimeType,
		source: "tool",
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
		assetId: asset.id,
		filename: asset.filename,
		mimeType,
		url: asset.url,
	})
	chatStore().updateMessage(
		chatStore().findMessage(owner.messageId)!.chat.metadata.id,
		owner.messageId,
		(message) => {
			message.content = normalizeContent(serializeContent(priorContent))
		},
	)
	resolve({ ok: true, text: "Image generated.", attachments: [{ assetId: asset.id, filename: "message-label.png" }] })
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
	expect(parts).toContainEqual(expect.objectContaining({ type, assetId: asset.id, filename: "message-label.png" }))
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
	const busy = await holdRun()
	resolve({ ok: false, text: "GPU worker failed" })
	await waiting
	await vi.waitFor(() => {
		expect(getToolJobStore().failures()).toHaveLength(1)
	})
	const events = await import("../../chat/tool-job-failures")
	await events.dispatchToolFailures()
	expect(mocks.start).not.toHaveBeenCalled()
	await finishRun(busy, "done")
	await events.dispatchToolFailures()
	expect(mocks.start).toHaveBeenCalledWith(expect.objectContaining({ sessionId: "chat", messages: [] }))
	const consumed = await events.takeToolJobFailures({ id: "continuation", sessionId: "chat" } as Parameters<
		typeof events.takeToolJobFailures
	>[0])
	expect(consumed.messages[0]).toMatchObject({
		role: "system",
		content: expect.stringContaining("GPU worker failed") as unknown,
	})
	expect(
		(
			await events.takeToolJobFailures({ id: "duplicate", sessionId: "chat" } as Parameters<
				typeof events.takeToolJobFailures
			>[0])
		).ids,
	).toEqual([])
	events.acknowledgeToolJobFailures(consumed.ids, "continuation")
	expect({ n: fixtureAllRows(chatStore()).filter((row) => row.role === "user").length }).toEqual({ n: 0 })
	expect(await events.hasToolJobFailures("chat")).toBe(false)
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
	const consumed = await events.takeToolJobFailures(
		{ id: "continuation", sessionId: "chat" } as Parameters<typeof events.takeToolJobFailures>[0],
		options.toolFailureIds,
	)
	expect(consumed.ids).toHaveLength(1)
	expect(consumed.messages[0].content).toContain("First failed")
	expect(consumed.messages[0].content).not.toContain("Second failed")
	events.acknowledgeToolJobFailures(consumed.ids, "continuation")
	await finishHeldRuns()
	await events.dispatchToolFailures()
	expect(mocks.start).toHaveBeenLastCalledWith(expect.objectContaining({ agentId: "second" }))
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
