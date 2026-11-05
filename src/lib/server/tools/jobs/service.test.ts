import { corruptJobPayloads } from "./test-support"
import { readFileSync } from "node:fs"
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
	vi.resetModules()
	vi.clearAllMocks()
	mocks.active = false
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
	vi.restoreAllMocks()
})
async function settle() {
	await new Promise((done) => setTimeout(done, 0))
}
it("retains queued and interrupted legacy memory actions while Songya is selected", async () => {
	const executor = service.getToolJobExecutor()
	const queued = executor.store.create({
		name: "memory_create",
		args: { content: "Precious accepted words" },
		callId: "old-capture",
		owner,
		resources: [],
		dependencies: [],
	})
	const interrupted = executor.store.create({
		name: "memory_update",
		args: { id: "existing", content: "Accepted correction" },
		callId: "old-edit",
		owner,
		resources: [],
		dependencies: [],
	})
	executor.store.claim(interrupted.id)
	const before = [executor.store.get(queued.id), executor.store.get(interrupted.id)]
	await executor.recover()
	await executor.tick()
	expect(mocks.execute).not.toHaveBeenCalled()
	expect([executor.store.get(queued.id), executor.store.get(interrupted.id)]).toEqual(before)
	const completed = executor.store.create({
		name: "memory_create",
		args: { content: "Previously saved" },
		callId: "completed-old-capture",
		owner,
		resources: [],
		dependencies: [],
	})
	executor.store.finish(completed.id, "succeeded", { ok: true, text: "Previously saved", data: { id: "old-record" } })
	await executor.recover()
	expect(executor.store.getResult(completed.id)).toEqual({
		ok: true,
		text: "Previously saved",
		data: { id: "old-record" },
	})
	expect(mocks.execute).not.toHaveBeenCalled()
})
it.each(["save_memory", "save_entity", "save_topic", "save_story"])(
	"retains interrupted Songya %s for recovery with its original invocation",
	async (tool) => {
		mocks.execute
			.mockImplementationOnce(
				(_job, signal: AbortSignal) =>
					new Promise((_done, reject) => {
						signal.addEventListener("abort", () => reject(signal.reason as Error), { once: true })
					}),
			)
			.mockResolvedValue({ ok: true, text: "Original receipt recovered" })
		const executor = service.getToolJobExecutor()
		const input = {
			name: `mcp__songya__${tool}`,
			args: { append: "Precious words" },
			callId: "songya-original",
			owner,
			resources: [],
			dependencies: [],
		}
		const job = executor.store.create(input)
		await executor.tick()
		await vi.waitFor(() => expect(mocks.execute).toHaveBeenCalledOnce())
		await service.stopToolJobs()
		expect(executor.store.get(job.id)?.status).toBe("running")
		const recovered = service.getToolJobExecutor()
		await recovered.recover()
		await vi.waitFor(() => expect(recovered.store.get(job.id)?.status).toBe("succeeded"))
		expect(mocks.execute).toHaveBeenCalledTimes(2)
		const replay = mocks.execute.mock.calls[1][0] as import("./store").ToolJob
		expect(replay).toMatchObject({ id: job.id, callId: input.callId, args: input.args, owner })
	},
)
it.each(["save_memory", "save_entity", "save_topic", "save_story"])(
	"preserves dispatched Songya %s when the caller shuts down",
	async (tool) => {
		const { RuntimeShutdownError } = await import("../../core/shutdown")
		mocks.execute.mockImplementation(
			(_job, signal: AbortSignal) =>
				new Promise((_done, reject) => {
					signal.addEventListener("abort", () => reject(signal.reason as Error), { once: true })
				}),
		)
		const abort = new AbortController()
		const waiting = service
			.dispatchToolJob({
				name: `mcp__songya__${tool}`,
				args: { append: "accepted words" },
				callId: "dispatched-songya",
				owner,
				resources: [],
				dependencies: [],
				signal: abort.signal,
			})
			.catch((error) => error as Error)
		await vi.waitFor(() => expect(mocks.execute).toHaveBeenCalledOnce())
		const store = service.getToolJobExecutor().store
		const job = store.listMetadata().find((row) => row.callId === "dispatched-songya")!
		abort.abort(new RuntimeShutdownError())
		await service.stopToolJobs()
		expect(await waiting).toBeInstanceOf(RuntimeShutdownError)
		expect(store.getMetadata(job.id)).toMatchObject({ status: "running", cancelRequested: false })
	},
)
it("continues healthy failure delivery when damaged checkpoints defer cleanup", async () => {
	service.getToolJobExecutor()
	const id = `checkpoint:${"0".repeat(64)}`
	chatStore().update("chat", (chat) => {
		;((chat.state ??= {}).checkpoints ??= {})[id] = false
	})
	const saved = readFileSync(chatStore().path("chat"), "utf8")
	const events = await import("../../chat/tool-job-failures")
	const delivered = vi.spyOn(events, "dispatchToolFailures")
	const warning = vi.spyOn(console, "warn").mockImplementation(() => undefined)
	try {
		service.startToolJobs()
		await vi.waitFor(() => expect(delivered).toHaveBeenCalled())
		expect(warning).toHaveBeenCalledWith(
			"Tool checkpoint cleanup deferred; saved work preserved:",
			expect.stringContaining("unreadable"),
		)
		expect(readFileSync(chatStore().path("chat"), "utf8")).toBe(saved)
	} finally {
		delivered.mockRestore()
		warning.mockRestore()
	}
})
it("closes admission during shutdown while retaining an uninterruptible completed result", async () => {
	const { RuntimeShutdownError } = await import("../../core/shutdown")
	const job = service.enqueueToolJob({
		name: "controlled",
		args: {},
		callId: "closing",
		owner,
		resources: [],
		dependencies: [],
	})
	await vi.waitFor(() => expect(mocks.execute).toHaveBeenCalledOnce())
	const store = service.getToolJobExecutor().store
	const stopping = service.stopToolJobs()
	expect(() =>
		service.enqueueToolJob({
			name: "controlled",
			args: {},
			callId: "late",
			owner,
			resources: [],
			dependencies: [],
		}),
	).toThrow(RuntimeShutdownError)
	resolve({ ok: true, text: "completed during shutdown" })
	await stopping
	expect(store.get(job.id)).toMatchObject({ status: "succeeded", result: { text: "completed during shutdown" } })
	expect(mocks.execute).toHaveBeenCalledOnce()
})
it.each([
	"memory_create",
	"memory_list",
	"memory_vocabulary",
	"memory_graph",
	"generate_image",
	"generate_speech",
	"mcp__example__write",
])("waits for %s and returns its actual result", async (name) => {
	vi.spyOn(await import("../../core/settings"), "loadDeviceSettings").mockReturnValue({
		memoryEngine: "legacy",
	} as import("@clara/shared").DeviceSettings)
	let completed = false
	const waiting = service
		.dispatchToolJob({
			name,
			args: { action: "create", record: { title: "A memory" } },
			callId: "memory",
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
	expect(result).not.toHaveProperty("execution")
	expect(service.getToolJobExecutor().store.list()[0].status).toBe("succeeded")
})
async function dispatch() {
	return service.dispatchToolJob({
		name: "generate_image",
		args: { prompt: "sky" },
		callId: "call",
		owner,
		resources: [],
		dependencies: [],
	})
}
it.each(["dispatch", "wait"])(
	"preserves a partial result while %s retries its failure acknowledgement",
	async (path) => {
		// The live caller owns delivery until it receives the saved result.
		mocks.run.mockReturnValue({ status: "running" })
		const executor = service.getToolJobExecutor()
		const dismiss = vi.spyOn(executor.store, "dismissFailure").mockImplementationOnce(() => {
			throw new Error("Failure acknowledgement storage unavailable")
		})
		const log = vi.spyOn(console, "error").mockImplementation(() => {
			// The acknowledgement failure is deliberately injected below.
		})
		let received = false
		let waiting: Promise<ToolResult>
		if (path === "dispatch") waiting = dispatch()
		else {
			const job = service.enqueueToolJob({
				name: "generate_speech",
				args: {},
				callId: "call",
				owner,
				resources: [],
				dependencies: [],
			})
			waiting = service.waitForToolJob(job.id)
		}
		const result = waiting.then((output) => {
			received = true
			return output
		})
		await vi.waitFor(() => expect(mocks.execute).toHaveBeenCalledOnce())
		const saved: ToolResult = {
			ok: false,
			text: "Speech saved; playback failed.",
			data: { partialOutcome: true },
			attachments: [{ assetId: "saved-speech" }],
		}
		vi.useFakeTimers()
		try {
			resolve(saved)
			await vi.advanceTimersByTimeAsync(0)
			expect(dismiss).toHaveBeenCalledOnce()
			expect(received).toBe(false)
			await vi.advanceTimersByTimeAsync(3000)
			expect(await result).toEqual(expect.objectContaining(saved))
			expect(dismiss).toHaveBeenCalledTimes(2)
			expect(executor.store.failures()).toEqual([])
			expect(mocks.execute).toHaveBeenCalledOnce()
		} finally {
			vi.useRealTimers()
			dismiss.mockRestore()
			log.mockRestore()
		}
	},
)
it.each([
	["image", "image/png"],
	["video", "video/mp4"],
])("attaches a completed %s to the original message exactly once", async (type, mimeType) => {
	const waiting = dispatch()
	await vi.waitFor(() => expect(mocks.execute).toHaveBeenCalledOnce())
	const id = service.getToolJobExecutor().store.listMetadata()[0].id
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
	await waiting
	await vi.waitFor(async () => {
		await executor.tick()
		expect(executor.store.files.get(id)?.archived).toBe(true)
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
	await vi.waitFor(() => expect(mocks.execute).toHaveBeenCalledOnce())
	fixtureRunRecord(chatStore(), owner.runId, "Interrupted", "chat", "interrupted", 1, 1)
	// Establish an active run before failure publication can dispatch a continuation.
	mocks.active = true
	resolve({ ok: false, text: "GPU worker failed" })
	await waiting
	await vi.waitFor(async () => {
		await service.getToolJobExecutor().tick()
		expect(service.getToolJobExecutor().store.failures()).toHaveLength(1)
	})
	const events = await import("../../chat/tool-job-failures")
	events.dispatchToolFailures()
	expect(mocks.start).not.toHaveBeenCalled()
	mocks.active = false
	events.dispatchToolFailures()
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
	const waiting = dispatch()
	await settle()
	const executor = service.getToolJobExecutor()
	const job = executor.store.list()[0]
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
	await vi.waitFor(async () => {
		await executor.tick()
		expect(executor.store.files.get(job.id)?.archived).toBe(true)
	})
	expect(executor.store.failures()).toEqual([])
})
it("retains the originating agent, skill and generation options for an idle failure", async () => {
	const options = { agentId: "chosen-agent", skillId: "chosen-skill", temperature: 0.65, maxTokens: 2048 }
	const waiting = service.dispatchToolJob({
		name: "generate_image",
		args: { prompt: "sky" },
		callId: "call",
		owner: { ...owner, continuation: options },
		resources: [],
		dependencies: [],
	})
	await vi.waitFor(() => expect(mocks.execute).toHaveBeenCalledOnce())
	fixtureRunRecord(chatStore(), owner.runId, "Interrupted", "chat", "interrupted", 1, 1)
	resolve({ ok: false, text: "Worker failed" })
	await waiting
	await vi.waitFor(async () => {
		await service.getToolJobExecutor().tick()
		expect(service.getToolJobExecutor().store.failures()).toHaveLength(1)
	})
	const events = await import("../../chat/tool-job-failures")
	events.dispatchToolFailures()
	expect(mocks.start).toHaveBeenCalledWith(expect.objectContaining({ ...options, sessionId: "chat", messages: [] }))
})
it("dispatches orphaned results with different agent options as separate continuations", async () => {
	const store = service.getToolJobExecutor().store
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
	events.dispatchToolFailures()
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
	events.dispatchToolFailures()
	expect(mocks.start).toHaveBeenLastCalledWith(expect.objectContaining({ agentId: "second" }))
})
it("defers delivery without loading result bodies and skips bodies already projected", async () => {
	const executor = service.getToolJobExecutor()
	await settle()
	const job = executor.store.create({
		name: "action",
		args: {},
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
		callId: "old",
		owner,
		resources: [],
		dependencies: [],
	})
	executor.store.finish(old.id, "succeeded", { ok: true, text: "Historical output" })
	executor.store.markDelivered(old.id)
	const job = executor.store.create({
		name: "action",
		args: {},
		callId: "new",
		owner,
		resources: [],
		dependencies: [],
	})
	await service.cancelRunToolJobs(owner.runId)
	expect(executor.store.getMetadata(job.id)?.status).toBe("cancelled")
	expect(executor.store.files.get(old.id)?.archived).toBe(true)
})
it("allows waiting playbooks to coordinate without consuming ordinary tool worker slots", async () => {
	let finish!: () => void
	const childDone = new Promise<void>((done) => {
		finish = done
	})
	const parents = Array.from({ length: 8 }, (_, index) =>
		service.dispatchToolJob({
			name: "run_playbook",
			args: {},
			callId: `parent-${index}`,
			owner,
			resources: [],
			dependencies: [],
			execute: async () => {
				await childDone
				return { ok: true, text: "saved" }
			},
		}),
	)
	await vi.waitFor(() => expect(service.getToolJobExecutor().store.listMetadata(["running"])).toHaveLength(8))
	const child = await service.dispatchToolJob({
		name: "read_file",
		args: {},
		callId: "child",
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
	for (const parent of await Promise.all(parents)) expect(parent.ok).toBe(true)
	await settle()
})

it.each(["live", "persisted"])("does not resume a delayed failure after %s cancellation", async (source) => {
	const waiting = dispatch()
	await vi.waitFor(() => expect(mocks.execute).toHaveBeenCalledOnce())
	mocks.active = true
	if (source === "live") mocks.run.mockReturnValue({ status: "cancelled" })
	else fixtureRunRecord(chatStore(), owner.runId, "Stopped deliberately", "chat", "cancelled", 1, 1)
	resolve({ ok: false, text: "A late failure after stopping" })
	const executor = service.getToolJobExecutor()
	expect((await waiting).ok).toBe(false)
	await executor.tick()
	mocks.active = false
	const events = await import("../../chat/tool-job-failures")
	events.dispatchToolFailures()
	expect(mocks.start).not.toHaveBeenCalled()
	expect(events.hasToolJobFailures("chat")).toBe(false)
	expect(JSON.stringify(chatStore().messages("chat"))).toContain("A late failure after stopping")
	expect(
		events.takeToolJobFailures({ id: "unrelated", sessionId: "chat" } as Parameters<
			typeof events.takeToolJobFailures
		>[0]).messages,
	).toEqual([])
})
