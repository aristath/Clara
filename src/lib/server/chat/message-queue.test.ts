import { resetTestChatFiles } from "./file-test-support"
import { fixtureRunRecord } from ".//file-test-support"
import { createQueueRecord, updateQueueRecord } from ".//queue-store"
import { finishChatRunRecord } from ".//../observability/chat-run-history"
import { recoverFileChats } from ".//recovery"
import { fixtureAllRows } from ".//file-test-support"
import { queuedRecords } from ".//queue-store"
import { allChatRunRecords } from ".//../observability/chat-run-history"
import { chatStore } from ".//file-store"
import { fixtureMessage, fixtureSession, fixtureSessionChange } from ".//file-test-support"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
type SessionsHandle = ReturnType<typeof import("../core/user-db").createUserStateDb>
import { currentUserId, runWithUserContext } from "../core/users"
import { textContent } from "@clara/shared"
import type { ChatRun, SteeredMessage } from "./run-state"
import { ToolJobExecutor } from "../tools/jobs/executor"
import { ToolJobStore } from "../tools/jobs/store"
import { GoalStore } from "./goals"

const mocks = vi.hoisted(() => ({
	handle: null as unknown as SessionsHandle,
	start: vi.fn(),
	steerable: vi.fn(),
	steer: vi.fn(),
	active: new Set<string>(),
	locked: new Set<string>(),
}))
vi.mock("../core/user-db", async () => {
	const real = await vi.importActual<typeof import("../core/user-db")>("../core/user-db")
	return { ...real, getUserStateHandle: () => mocks.handle }
})
vi.mock("./sessions", () => ({
	getChatSession: (id: string) => chatStore().session(id),
	chatSessionIsLocked: (id: string) => mocks.locked.has(id),
	appendChatMessage: (sessionId: string, role: "user" | "assistant", content: unknown) => ({
		id: fixtureMessage(chatStore(), sessionId, role, JSON.stringify(content), Date.now()),
	}),
}))
vi.mock("./runner", () => ({
	getSteerableChatRun: mocks.steerable,
	enqueueSteer: mocks.steer,
	getChatRun: (id: string | null, sessionId: string | null) =>
		runs.find((item) => (id ? item.run.id === id : item.run.sessionId === sessionId))?.run ?? null,
	hasRunningChatRun: (id: string) => mocks.active.has(id),
	startPersistentChatRun: mocks.start,
}))
let diskDir: string | null = null
let queue: typeof import("./message-queue")
const runs: { run: ChatRun; finish: () => void }[] = []
beforeEach(async () => {
	resetTestChatFiles(chatStore())
	vi.resetModules()
	vi.clearAllMocks()
	mocks.steerable.mockReturnValue(null)
	mocks.active.clear()
	mocks.locked.clear()
	runs.length = 0
	const { createUserStateDb } = await import("../core/user-db")
	mocks.handle = createUserStateDb(":memory:")
	for (const id of ["a", "b"]) fixtureSession(chatStore(), id, id, 1, 1, null)
	mocks.start.mockImplementation((input: { sessionId: string }) => {
		const run = {
			id: `run-${runs.length}`,
			sessionId: input.sessionId,
			status: "running",
			phase: "preparing",
		} as ChatRun
		mocks.active.add(input.sessionId)
		const completion = new Promise<void>((resolve) => {
			runs.push({
				run,
				finish: () => {
					mocks.active.delete(input.sessionId)
					resolve()
				},
			})
		})
		return { run, completion }
	})
	queue = await import("./message-queue")
})
afterEach(async () => {
	queue.stopChatMessageQueue()
	for (const item of runs) {
		item.run.status = "done"
		item.finish()
	}
	await new Promise((resolve) => setTimeout(resolve, 0))
	mocks.handle.db.close()
	if (diskDir) {
		rmSync(diskDir, { recursive: true, force: true })
		diskDir = null
	}
})
function enqueue(text: string, requestId = text, sessionId = "a") {
	return queue.queueChatMessage({ requestId, sessionId, content: textContent(text) })
}
async function settle() {
	await new Promise((resolve) => setTimeout(resolve, 0))
}

function waitingGoal(sessionId = "a") {
	const goals = new GoalStore(mocks.handle.db)
	const goal = goals.create(sessionId, "Build a story", "Verified manifest", "create", {
		agentId: "story-agent",
		temperature: 0.4,
	})
	const jobs = new ToolJobStore(mocks.handle.db)
	const job = jobs.create({
		name: "generate_image",
		args: {},
		callId: `image-${sessionId}`,
		mode: "async",
		owner: { userId: currentUserId(), sessionId, goalId: goal.id, runId: "original", workspace: "/tmp" },
		resources: [],
		dependencies: [],
	})
	goals.update(sessionId, goal.id, { status: "waiting", progress: "Rendering" })
	return { goals, goal, jobs, job }
}

it("resumes ready goals exactly once without a browser or a fabricated user row", async () => {
	const { goals, goal, jobs, job } = waitingGoal()
	await queue.processChatMessageQueue()
	expect(mocks.start).not.toHaveBeenCalled()
	jobs.finish(job.id, "succeeded", { ok: true, text: "image.png" })
	await queue.processChatMessageQueue()
	await queue.processChatMessageQueue()
	expect(mocks.start).toHaveBeenCalledOnce()
	expect(mocks.start).toHaveBeenCalledWith(
		expect.objectContaining({
			sessionId: "a",
			messages: [],
			resumeJobIds: [job.id],
			goalResume: { id: goal.id, revision: 3 },
			agentId: "story-agent",
			temperature: 0.4,
		}),
		expect.any(String),
	)
	expect(goals.get("a")?.status).toBe("active")
	expect(queue.listQueuedChatMessages("a")).toEqual([])
	expect({ n: fixtureAllRows(chatStore()).filter((row) => row.role === "user").length }).toEqual({ n: 0 })
})

it("gives real user input priority over a ready goal continuation", async () => {
	const { goals, goal, jobs, job } = waitingGoal()
	jobs.finish(job.id, "succeeded", { ok: true, text: "image.png" })
	enqueue("Change the story setting")
	await queue.processChatMessageQueue()
	expect(mocks.start).toHaveBeenCalledOnce()
	expect(mocks.start.mock.calls[0][0]).not.toHaveProperty("goalResume")
	expect(mocks.start.mock.calls[0][0]).not.toHaveProperty("resumeJobIds")
	expect(fixtureAllRows(chatStore()).map(({ role, content }) => ({ role, content }))).toEqual([
		expect.objectContaining({
			role: "user",
			content: expect.stringContaining("Change the story setting") as unknown,
		}),
	])
	goals.update("a", goal.id, { status: "cancelled" })
})

it("does not treat completed goal work as recovery for a fresh repeated request", async () => {
	const { goals, goal, jobs, job } = waitingGoal()
	jobs.finish(job.id, "succeeded", { ok: true, text: "old.png" })
	goals.complete("a", goal.id, "Verified old.png")
	enqueue("Generate another image with the same prompt")
	await queue.processChatMessageQueue()
	expect(mocks.start).toHaveBeenCalledOnce()
	expect(mocks.start.mock.calls[0][0]).not.toHaveProperty("resumeJobIds")
	expect(mocks.start).toHaveBeenCalledWith(
		expect.objectContaining({ messages: [expect.objectContaining({ role: "user" })] as unknown }),
		expect.any(String),
	)
})

it("retains protection for unresolved unknown actions while allowing resolved replacements", async () => {
	const { goals, goal, jobs, job } = waitingGoal()
	jobs.finish(job.id, "unknown", { ok: false, text: "Inspect before repeating" })
	goals.update("a", goal.id, { status: "blocked", progress: "Need to inspect the target" })
	enqueue("Inspect the target")
	await queue.processChatMessageQueue()
	expect(mocks.start).toHaveBeenCalledWith(expect.objectContaining({ resumeJobIds: [job.id] }), expect.any(String))
	runs[0].run.status = "done"
	runs[0].finish()
	await settle()
	goals.update("a", goal.id, { resolved_job_ids: [job.id], progress: "Inspected target; action did not happen" })
	enqueue("Try the action again")
	await queue.processChatMessageQueue()
	expect(mocks.start.mock.calls[1][0]).not.toHaveProperty("resumeJobIds")
})

it.each(["paused", "blocked", "cancelled"] as const)("does not wake a %s goal even on job failure", async (status) => {
	const { goals, goal, jobs, job } = waitingGoal()
	goals.update("a", goal.id, { status })
	jobs.finish(job.id, "failed", { ok: false, text: "Render failed" })
	await queue.processChatMessageQueue()
	expect(mocks.start).not.toHaveBeenCalled()
	expect(goals.get("a")?.status).toBe(status)
})

it("waits for every selected dependency and passes failed/unknown outcomes for inspection", async () => {
	const { goals, goal, jobs, job } = waitingGoal()
	const second = jobs.create({
		name: "generate_speech",
		args: {},
		callId: "speech",
		mode: "async",
		owner: { ...job.owner },
		resources: [],
		dependencies: [],
	})
	goals.update("a", goal.id, { status: "waiting", job_ids: [job.id, second.id] })
	jobs.finish(job.id, "failed", { ok: false, text: "Render failed" })
	await queue.processChatMessageQueue()
	expect(mocks.start).not.toHaveBeenCalled()
	jobs.finish(second.id, "unknown", { ok: false, text: "Outcome needs inspection" })
	await queue.processChatMessageQueue()
	expect(mocks.start).toHaveBeenCalledWith(
		expect.objectContaining({ messages: [], resumeJobIds: [job.id, second.id] }),
		expect.any(String),
	)
	expect(() => goals.complete("a", goal.id, "Done")).toThrow(/unresolved/)
})

it("recovers a runnable saved goal after module restart, without a send receipt", async () => {
	const goals = new GoalStore(mocks.handle.db)
	const goal = goals.create("a", "Saved task", "Verified outcome")
	queue.stopChatMessageQueue()
	vi.resetModules()
	queue = await import("./message-queue")
	await queue.processChatMessageQueue()
	expect(mocks.start).toHaveBeenCalledWith(
		expect.objectContaining({ messages: [], goalResume: { id: goal.id, revision: 1 } }),
		expect.any(String),
	)
	expect({ n: fixtureAllRows(chatStore()).length }).toEqual({ n: 0 })
})

it("restores waiting goal/job ownership from disk and resumes unknown accepted work for inspection", async () => {
	const { createUserStateDb } = await import("../core/user-db")
	diskDir = mkdtempSync(join(tmpdir(), "clara-goal-queue-"))
	const path = join(diskDir, "sessions.db")
	mocks.handle.db.close()
	mocks.handle = createUserStateDb(path)
	recoverFileChats(chatStore())
	if (!chatStore().session("a")) fixtureSession(chatStore(), "a", "a", 1, 1, null)
	const { goal, jobs, job } = waitingGoal()
	jobs.finish(job.id, "unknown", {
		ok: false,
		text: "Accepted action outcome is uncertain; inspect before repeating",
	})
	queue.stopChatMessageQueue()
	mocks.handle.db.close()
	mocks.handle = createUserStateDb(path)
	recoverFileChats(chatStore())
	vi.resetModules()
	queue = await import("./message-queue")
	await queue.processChatMessageQueue()
	expect(mocks.start).toHaveBeenCalledWith(
		expect.objectContaining({ messages: [], resumeJobIds: [job.id], goalResume: { id: goal.id, revision: 3 } }),
		expect.any(String),
	)
	expect(new GoalStore(mocks.handle.db).jobs("a")).toMatchObject([{ id: job.id, status: "unknown" }])
	expect({ n: fixtureAllRows(chatStore()).filter((row) => row.role === "user").length }).toEqual({ n: 0 })
})

it("does not let a failed internal continuation block the next user message", async () => {
	const { goals, goal, jobs, job } = waitingGoal()
	jobs.finish(job.id, "succeeded", { ok: true, text: "Ready" })
	await queue.processChatMessageQueue()
	runs[0].run.status = "error"
	runs[0].run.error = "Model unavailable"
	runs[0].finish()
	await settle()
	expect(goals.get("a")).toMatchObject({ id: goal.id, status: "blocked", progress: "Model unavailable" })
	enqueue("Inspect the saved job")
	await queue.processChatMessageQueue()
	expect(mocks.start).toHaveBeenCalledTimes(2)
	expect(queue.listQueuedChatMessages("a")).toHaveLength(1)
})

it("resumes waiting-for-user only after persisting a new real user message", async () => {
	const goals = new GoalStore(mocks.handle.db)
	const goal = goals.create("a", "Task", "Done")
	goals.update("a", goal.id, { status: "waiting", wait_for: "user", progress: "Need a choice" })
	await queue.processChatMessageQueue()
	expect(mocks.start).not.toHaveBeenCalled()
	enqueue("Choose the garden")
	await queue.processChatMessageQueue()
	expect(goals.get("a")?.status).toBe("active")
	expect(mocks.start.mock.calls[0][0]).not.toHaveProperty("goalResume")
})

it.each(["archived", "private"])("does not admit goals from an %s conversation", async (kind) => {
	const { jobs, job } = waitingGoal()
	jobs.finish(job.id, "succeeded", { ok: true, text: "Ready" })
	if (kind === "archived")
		chatStore().update("a", (chat) => {
			chat.metadata.archived_at = 1
		})
	else
		chatStore().update("a", (chat) => {
			chat.metadata.meta.privacy = { private: true, password: { algorithm: "scrypt", salt: "x", hash: "x" } }
		})
	await queue.processChatMessageQueue()
	expect(mocks.start).not.toHaveBeenCalled()
})

it("discards a stale internal receipt after the goal was paused", async () => {
	const { goals, goal, jobs, job } = waitingGoal()
	jobs.finish(job.id, "succeeded", { ok: true, text: "Ready" })
	goals.update("a", goal.id, { status: "active" })
	createQueueRecord({
		request_id: "old-goal",
		session_id: "a",
		content: JSON.stringify(textContent("")),
		options: JSON.stringify({ goalResume: { id: goal.id, revision: 3 } }),
		status: "queued",
		message_id: null,
		run_id: null,
		error: null,
		created_at: 1,
	})
	goals.update("a", goal.id, { status: "paused", progress: "User paused before dispatch" })
	await queue.processChatMessageQueue()
	expect(mocks.start).not.toHaveBeenCalled()
	expect(
		queuedRecords()
			.filter((row) => row.request_id === "old-goal")
			.map(({ status }) => ({ status }))
			.at(0),
	).toEqual({
		status: "done",
	})
})

it("acknowledges a retried steer only once even after the run finishes", () => {
	const run = { id: "active" } as ChatRun
	mocks.steerable.mockReturnValue(run)
	const input = { requestId: "steer", sessionId: "a", content: textContent("New direction") }
	const messageId = queue.trySteerChatMessage(input)
	expect(messageId).toEqual(expect.any(Number))
	expect(mocks.steer).toHaveBeenCalledWith(run, { messageId, content: input.content })
	mocks.steerable.mockReturnValue(null)
	expect(queue.trySteerChatMessage(input)).toBe(messageId)
	expect(mocks.steer).toHaveBeenCalledOnce()
	expect(queue.listQueuedChatMessages("a")).toEqual([])
	expect({ count: fixtureAllRows(chatStore()).length }).toEqual({ count: 1 })
	expect(() => queue.trySteerChatMessage({ ...input, content: textContent("Different") })).toThrow(
		/different message/,
	)
})

it("leaves no receipt when there is no active run, allowing ordinary queue fallback", () => {
	const input = { requestId: "idle", sessionId: "a", content: textContent("Next") }
	expect(queue.trySteerChatMessage(input)).toBeNull()
	expect(queue.listQueuedChatMessages("a")).toEqual([])
	expect(queue.queueChatMessage(input).status).toBe("queued")
})

it("stores acknowledged messages durably with idempotency before any inference", () => {
	const first = enqueue("first")
	expect(enqueue("first").id).toBe(first.id)
	expect(queue.listQueuedChatMessages("a")).toHaveLength(1)
	expect({ count: fixtureAllRows(chatStore()).length }).toEqual({ count: 0 })
	expect(mocks.start).not.toHaveBeenCalled()
	expect(() => enqueue("different", "first")).toThrow(/different message/)
})

it("reports current processing phases and stops exposing them after completion", async () => {
	enqueue("phase visibility")
	expect(queue.listQueuedChatMessages("a")[0].phase).toBeNull()
	await queue.processChatMessageQueue()
	expect(queue.listQueuedChatMessages("a")[0].phase).toBe("preparing")
	runs[0].run.phase = "preparing"
	expect(queue.listQueuedChatMessages("a")[0].phase).toBe("preparing")
	runs[0].run.phase = "responding"
	expect(queue.listQueuedChatMessages("a")[0].phase).toBe("responding")
	runs[0].run.status = "done"
	expect(queue.listQueuedChatMessages("a")[0].phase).toBeNull()
	runs[0].finish()
	await settle()
	expect(queue.listQueuedChatMessages("a")).toEqual([])
})
it("processes messages in FIFO order with one run per conversation and allows another conversation concurrently", async () => {
	enqueue("first")
	enqueue("second")
	enqueue("other", "other", "b")
	await queue.processChatMessageQueue()
	expect(mocks.start).toHaveBeenCalledTimes(2)
	expect(queue.listQueuedChatMessages("a").map((row) => row.status)).toEqual(["running", "queued"])
	runs[0].run.status = "done"
	runs[0].finish()
	await settle()
	expect(mocks.start).toHaveBeenCalledTimes(3)
	expect(queue.listQueuedChatMessages("a")).toHaveLength(1)
	expect(JSON.stringify(mocks.start.mock.calls[2])).toContain("second")
})
it("recovers queued work from saved files after module restart without a browser", async () => {
	enqueue("saved before restart")
	queue.stopChatMessageQueue()
	vi.resetModules()
	queue = await import("./message-queue")
	await queue.processChatMessageQueue()
	expect(mocks.start).toHaveBeenCalledOnce()
	expect(JSON.stringify(mocks.start.mock.calls[0])).toContain("saved before restart")
})
it("recovers interrupted work using the same transcript row instead of appending the user message twice", async () => {
	const item = enqueue("interrupted")
	const messageId = fixtureMessage(chatStore(), "a", "user", JSON.stringify(textContent("interrupted")), 1)
	updateQueueRecord(item.id, { status: "running", message_id: messageId, run_id: "lost-run" })
	await queue.processChatMessageQueue()
	expect({ count: fixtureAllRows(chatStore()).filter((row) => row.role === "user").length }).toEqual({
		count: 1,
	})
	expect(mocks.start).toHaveBeenCalledWith(
		expect.objectContaining({ messages: [expect.objectContaining({ id: messageId })] }),
		expect.any(String),
	)
})
it("recognizes a completed run after a crash between run completion and queue bookkeeping", async () => {
	const item = enqueue("already done")
	fixtureRunRecord(chatStore(), "finished", "title", "a", "running", 1, 1)
	finishChatRunRecord("finished", "done")
	updateQueueRecord(item.id, { status: "running", run_id: "finished" })
	await queue.processChatMessageQueue()
	expect(mocks.start).not.toHaveBeenCalled()
	expect(queue.listQueuedChatMessages("a")).toEqual([])
})
it("retains messages while locked, archived, or an existing run is busy, then dispatches after it becomes possible", async () => {
	enqueue("wait")
	mocks.locked.add("a")
	await queue.processChatMessageQueue()
	expect(mocks.start).not.toHaveBeenCalled()
	mocks.locked.clear()
	fixtureSessionChange(chatStore(), "a", { archived_at: 1, updated_at: 1 })
	await queue.processChatMessageQueue()
	expect(mocks.start).not.toHaveBeenCalled()
	fixtureSessionChange(chatStore(), "a", { archived_at: null, updated_at: 1 })
	mocks.active.add("a")
	await queue.processChatMessageQueue()
	expect(mocks.start).not.toHaveBeenCalled()
	mocks.active.clear()
	await queue.processChatMessageQueue()
	expect(mocks.start).toHaveBeenCalledOnce()
})
it("keeps failures retryable and does not let later messages overtake a failed head", async () => {
	enqueue("first")
	enqueue("second")
	await queue.processChatMessageQueue()
	runs[0].run.status = "error"
	runs[0].run.error = "Model unavailable"
	runs[0].finish()
	await settle()
	expect(mocks.start).toHaveBeenCalledOnce()
	const first = queue.listQueuedChatMessages("a")[0]
	expect(first.status).toBe("failed")
	expect(queue.retryQueuedChatMessage(first.id, "b")).toBe(false)
	expect(queue.retryQueuedChatMessage(first.id, "a")).toBe(true)
	await queue.processChatMessageQueue()
	expect(mocks.start).toHaveBeenCalledTimes(2)
	expect({ count: fixtureAllRows(chatStore()).filter((row) => row.role === "user").length }).toEqual({
		count: 1,
	})
})

it("preserves accepted actions across repeated failed-run retries, including actions added by a resumed run", async () => {
	const item = enqueue("perform the actions")
	await queue.processChatMessageQueue()
	const store = new ToolJobStore(mocks.handle.db)
	const ids: string[] = []
	for (let attempt = 0; attempt < 3; attempt++) {
		const active = runs[attempt]
		const job = store.create({
			name: "write_file",
			args: { action: attempt },
			callId: `action-${attempt}`,
			mode: "wait",
			owner: { userId: currentUserId(), sessionId: "a", runId: active.run.id, workspace: "/tmp" },
			resources: [],
			dependencies: [],
		})
		store.finish(job.id, "succeeded", { ok: true, text: "Completed", data: { large: "x".repeat(2_000_000) } })
		ids.push(job.id)
		active.run.status = "error"
		active.run.error = "model failed after the action"
		active.finish()
		await settle()
		expect(queue.retryQueuedChatMessage(item.id, "a")).toBe(true)
		await queue.processChatMessageQueue()
		expect(mocks.start).toHaveBeenLastCalledWith(
			expect.objectContaining({ messages: [], resumeJobIds: ids }),
			expect.any(String),
		)
	}
	expect({ n: fixtureAllRows(chatStore()).filter((row) => row.role === "user").length }).toEqual({ n: 1 })
})

it("waits for accepted wait jobs even when the user retries an ordinary failed run", async () => {
	const item = enqueue("wait for the action")
	await queue.processChatMessageQueue()
	const store = new ToolJobStore(mocks.handle.db)
	const job = store.create({
		name: "action",
		args: {},
		callId: "pending",
		mode: "wait",
		owner: { userId: currentUserId(), sessionId: "a", runId: runs[0].run.id, workspace: "/tmp" },
		resources: [],
		dependencies: [],
	})
	runs[0].run.status = "error"
	runs[0].run.error = "disconnected"
	runs[0].finish()
	await settle()
	expect(queue.retryQueuedChatMessage(item.id, "a")).toBe(true)
	await queue.processChatMessageQueue()
	expect(mocks.start).toHaveBeenCalledOnce()
	store.finish(job.id, "unknown", { ok: false, text: "Inspect target before another action" })
	await queue.processChatMessageQueue()
	expect(mocks.start).toHaveBeenLastCalledWith(
		expect.objectContaining({ messages: [], resumeJobIds: [job.id] }),
		expect.any(String),
	)
})
it("runs dispatch under the requesting user's context", async () => {
	await runWithUserContext("user-1", async () => {
		enqueue("owned")
		await queue.processChatMessageQueue()
		expect(currentUserId()).toBe("user-1")
	})
	expect(mocks.start).toHaveBeenCalledOnce()
})

it("treats intentional cancellation as finished so later queued messages can run", async () => {
	enqueue("cancel this")
	enqueue("next")
	await queue.processChatMessageQueue()
	runs[0].run.status = "cancelled"
	runs[0].finish()
	await settle()
	expect(mocks.start).toHaveBeenCalledTimes(2)
	expect(JSON.stringify(mocks.start.mock.calls[1])).toContain("next")
})

it("recovers the file queue after reopening the ancillary state database", async () => {
	const { createUserStateDb } = await import("../core/user-db")
	mocks.handle.db.close()
	diskDir = mkdtempSync(join(tmpdir(), "clara-queue-recovery-"))
	const path = join(diskDir, "sessions.sqlite")
	mocks.handle = createUserStateDb(path)
	recoverFileChats(chatStore())
	if (!chatStore().session("a")) fixtureSession(chatStore(), "a", "a", 1, 1, null)
	const item = enqueue("restart recovery")
	const id = fixtureMessage(chatStore(), "a", "user", JSON.stringify(textContent("restart recovery")), 1)
	fixtureRunRecord(chatStore(), "interrupted", "test", null, "running", 1, 1)
	updateQueueRecord(item.id, { status: "running", message_id: id, run_id: "interrupted" })
	mocks.handle.db.close()
	mocks.handle = createUserStateDb(path)
	recoverFileChats(chatStore())
	expect(
		allChatRunRecords()
			.filter((row) => row.id === "interrupted")
			.map(({ status }) => ({ status }))
			.at(0),
	).toEqual({
		status: "interrupted",
	})
	await queue.processChatMessageQueue()
	expect(mocks.start).toHaveBeenCalledOnce()
	expect({ count: fixtureAllRows(chatStore()).filter((row) => row.role === "user").length }).toEqual({
		count: 1,
	})
})

it("waits for interrupted durable wait jobs and resumes from their result without replaying the user request", async () => {
	const item = enqueue("send the email")
	const messageId = Number(fixtureMessage(chatStore(), "a", "user", JSON.stringify(textContent("send the email")), 1))
	fixtureRunRecord(chatStore(), "origin", "Origin", null, "interrupted", 1, 1)
	updateQueueRecord(item.id, { status: "running", message_id: messageId, run_id: "origin" })
	const store = new ToolJobStore(mocks.handle.db)
	const job = store.create({
		name: "himalaya_message_send",
		args: { recipient: "example" },
		mode: "wait",
		callId: "send",
		owner: { userId: currentUserId(), sessionId: "a", runId: "origin", workspace: "/tmp" },
		resources: [],
		dependencies: [],
	})
	store.claim(job.id)
	store.pending(job.id, [{ kind: "himalaya", id: "process" }], { ok: true, text: "Running" })
	await queue.processChatMessageQueue()
	expect(mocks.start).not.toHaveBeenCalled()
	expect(queue.listQueuedChatMessages("a")[0].status).toBe("running")
	store.finish(job.id, "succeeded", { ok: true, text: "Email sent" })
	await queue.processChatMessageQueue()
	expect(mocks.start).toHaveBeenCalledOnce()
	expect(mocks.start).toHaveBeenCalledWith(
		expect.objectContaining({ messages: [], resumeJobIds: [job.id] }),
		expect.any(String),
	)
	expect(store.list()).toHaveLength(1)
	expect({ n: fixtureAllRows(chatStore()).filter((row) => row.role === "user").length }).toEqual({ n: 1 })
})

it("retains the recovery checkpoint if the resumed run is itself interrupted", async () => {
	const item = enqueue("already accepted")
	const store = new ToolJobStore(mocks.handle.db)
	const job = store.create({
		name: "action",
		args: {},
		mode: "async",
		callId: "accepted",
		owner: { userId: currentUserId(), sessionId: "a", runId: "older", workspace: "/tmp" },
		resources: [],
		dependencies: [],
	})
	updateQueueRecord(item.id, {
		status: "running",
		run_id: "resumed",
		options: JSON.stringify({ resumeJobIds: [job.id] }),
	})
	await queue.processChatMessageQueue()
	expect(mocks.start).toHaveBeenCalledWith(
		expect.objectContaining({ messages: [], resumeJobIds: [job.id] }),
		expect.any(String),
	)
	expect(store.get(job.id)?.status).toBe("queued")
})

it("observes a pending external action across a disk restart without submitting it again", async () => {
	const { createUserStateDb } = await import("../core/user-db")
	mocks.handle.db.close()
	diskDir = mkdtempSync(join(tmpdir(), "clara-queue-job-recovery-"))
	const path = join(diskDir, "sessions.sqlite")
	mocks.handle = createUserStateDb(path)
	recoverFileChats(chatStore())
	if (!chatStore().session("a")) fixtureSession(chatStore(), "a", "a", 1, 1, null)
	const item = enqueue("send once")
	const messageId = Number(fixtureMessage(chatStore(), "a", "user", JSON.stringify(textContent("send once")), 1))
	fixtureRunRecord(chatStore(), "origin", "Origin", null, "running", 1, 1)
	updateQueueRecord(item.id, { status: "running", message_id: messageId, run_id: "origin" })
	const execute = vi.fn(() => Promise.resolve({ ok: true, text: "Accepted" }))
	const firstStore = new ToolJobStore(mocks.handle.db)
	const job = firstStore.create({
		name: "himalaya_message_send",
		args: {},
		mode: "wait",
		callId: "send",
		owner: {
			userId: currentUserId(),
			sessionId: "a",
			runId: "origin",
			workspace: "/tmp",
			continuation: { agentId: "mail-agent", skillId: "mail-skill", temperature: 0.4 },
		},
		resources: [],
		dependencies: [],
	})
	const first = new ToolJobExecutor(firstStore, {
		execute,
		track: () => [{ kind: "himalaya", id: "remote-process" }],
		poll: () => Promise.resolve(null),
	})
	await first.tick()
	await vi.waitFor(() => expect(firstStore.get(job.id)?.status).toBe("pending"))
	await first.shutdown()
	mocks.handle.db.close()
	mocks.handle = createUserStateDb(path)
	recoverFileChats(chatStore())
	const secondStore = new ToolJobStore(mocks.handle.db)
	const second = new ToolJobExecutor(secondStore, {
		execute,
		poll: () => Promise.resolve({ ok: true, text: "Sent" }),
	})
	try {
		await queue.processChatMessageQueue()
		expect(mocks.start).not.toHaveBeenCalled()
		await second.recover()
		await second.wait(job.id)
		await queue.processChatMessageQueue()
		expect(execute).toHaveBeenCalledOnce()
		expect(mocks.start).toHaveBeenCalledWith(
			expect.objectContaining({
				messages: [],
				resumeJobIds: [job.id],
				agentId: "mail-agent",
				skillId: "mail-skill",
				temperature: 0.4,
			}),
			expect.any(String),
		)
	} finally {
		await second.shutdown()
	}
})

it("reports active work even when no user queue receipt is visible", async () => {
	enqueue("goal turn")
	await queue.processChatMessageQueue()
	const run = runs[0].run
	Object.assign(run, { assistantMessageId: 42, phase: "preparing", steeringQueue: [], streamEvents: [] })
	queuedRecords()
		.filter((row) => row.session_id === "a")
		.map((row) => updateQueueRecord(row.id, { options: JSON.stringify({ goalResume: { id: "goal" } }) }))
	expect(queue.getChatQueueState("a")).toEqual({
		historyRevision: expect.any(String) as unknown,
		messages: [],
		run: { id: run.id, assistantMessageId: 42, phase: "preparing" },
		pendingSteerIds: [],
	})
})

it("retains pending steering until its delivery event and then clears it", async () => {
	enqueue("original turn")
	await queue.processChatMessageQueue()
	const run = runs[0].run
	Object.assign(run, { assistantMessageId: 42, steeringQueue: [], streamEvents: [] })
	mocks.steerable.mockReturnValue(run)
	mocks.steer.mockImplementation((_run: ChatRun, message: SteeredMessage) => {
		run.steeringQueue.push(message)
	})
	const messageId = queue.trySteerChatMessage({
		requestId: "pending-steer",
		sessionId: "a",
		content: textContent("new instruction"),
	})
	expect(messageId).not.toBeNull()
	expect(queue.getChatQueueState("a").pendingSteerIds).toEqual([messageId])
	run.steeringQueue = []
	expect(queue.getChatQueueState("a").pendingSteerIds).toEqual([messageId])
	run.streamEvents.push({ type: "steer", deliveredIds: [messageId!], assistantMessageId: 43 })
	expect(queue.getChatQueueState("a").pendingSteerIds).toEqual([])
	run.status = "done"
	expect(queue.getChatQueueState("a").run).toBeNull()
})

it("never dispatches discarded history after a crash before queue receipt cleanup", async () => {
	const old = enqueue("Old instruction", "discarded-receipt")
	chatStore().update("a", (chat) => {
		chat.metadata.meta.history_queue_cutoff = old.id
	})
	expect(queue.listQueuedChatMessages("a")).toEqual([])
	await queue.processChatMessageQueue()
	expect(mocks.start).not.toHaveBeenCalled()
	expect(queuedRecords().find((row) => row.id === old.id)).toMatchObject({ status: "done" })
	const retried = enqueue("Old instruction", "discarded-receipt")
	expect(retried.status).toBe("done")
	enqueue("New instruction", "new-after-edit")
	await queue.processChatMessageQueue()
	expect(mocks.start).toHaveBeenCalledOnce()
	expect((mocks.start.mock.calls[0][0] as { messages: { content: unknown }[] }).messages[0].content).toEqual(
		textContent("New instruction"),
	)
})

it("dispatches a healthy conversation when an unrelated transcript needs repair", async () => {
	const { writeFileSync } = await import("node:fs")
	enqueue("Healthy request", "healthy-receipt", "b")
	writeFileSync(chatStore().path("a"), "damaged transcript")
	await queue.processChatMessageQueue()
	expect(mocks.start).toHaveBeenCalledOnce()
	expect((mocks.start.mock.calls[0][0] as { sessionId: string }).sessionId).toBe("b")
})
