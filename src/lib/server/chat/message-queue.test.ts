import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
type SessionsHandle = ReturnType<typeof import("../core/user-db").createSessionsDb>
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
	return { ...real, getSessionsHandle: () => mocks.handle }
})
vi.mock("./sessions", () => ({
	getChatSession: (id: string) => mocks.handle.stmts.getSession.get(id),
	chatSessionIsLocked: (id: string) => mocks.locked.has(id),
	appendChatMessage: (sessionId: string, role: string, content: unknown) => ({
		id: mocks.handle.stmts.insertMessage.run(sessionId, role, JSON.stringify(content), Date.now())
			.lastInsertRowid as number,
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
	vi.resetModules()
	vi.clearAllMocks()
	mocks.steerable.mockReturnValue(null)
	mocks.active.clear()
	mocks.locked.clear()
	runs.length = 0
	const { createSessionsDb } = await import("../core/user-db")
	mocks.handle = createSessionsDb(":memory:")
	for (const id of ["a", "b"]) mocks.handle.stmts.insertSession.run(id, id, 1, 1, null)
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
	)
	expect(goals.get("a")?.status).toBe("active")
	expect(queue.listQueuedChatMessages("a")).toEqual([])
	expect(mocks.handle.db.prepare("SELECT count(*) AS n FROM messages WHERE role='user'").get()).toEqual({ n: 0 })
})

it("gives real user input priority over a ready goal continuation", async () => {
	const { goals, goal, jobs, job } = waitingGoal()
	jobs.finish(job.id, "succeeded", { ok: true, text: "image.png" })
	enqueue("Change the story setting")
	await queue.processChatMessageQueue()
	expect(mocks.start).toHaveBeenCalledOnce()
	expect(mocks.start.mock.calls[0][0]).not.toHaveProperty("goalResume")
	expect(mocks.start.mock.calls[0][0]).not.toHaveProperty("resumeJobIds")
	expect(mocks.handle.db.prepare("SELECT role,content FROM messages").all()).toEqual([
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
	)
})

it("retains protection for unresolved unknown actions while allowing resolved replacements", async () => {
	const { goals, goal, jobs, job } = waitingGoal()
	jobs.finish(job.id, "unknown", { ok: false, text: "Inspect before repeating" })
	goals.update("a", goal.id, { status: "blocked", progress: "Need to inspect the target" })
	enqueue("Inspect the target")
	await queue.processChatMessageQueue()
	expect(mocks.start).toHaveBeenCalledWith(expect.objectContaining({ resumeJobIds: [job.id] }))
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
	)
	expect(mocks.handle.db.prepare("SELECT count(*) AS n FROM messages").get()).toEqual({ n: 0 })
})

it("restores waiting goal/job ownership from disk and resumes unknown accepted work for inspection", async () => {
	const { createSessionsDb } = await import("../core/user-db")
	diskDir = mkdtempSync(join(tmpdir(), "clara-goal-queue-"))
	const path = join(diskDir, "sessions.db")
	mocks.handle.db.close()
	mocks.handle = createSessionsDb(path)
	mocks.handle.stmts.insertSession.run("a", "a", 1, 1, null)
	const { goal, jobs, job } = waitingGoal()
	jobs.finish(job.id, "unknown", {
		ok: false,
		text: "Accepted action outcome is uncertain; inspect before repeating",
	})
	queue.stopChatMessageQueue()
	mocks.handle.db.close()
	mocks.handle = createSessionsDb(path)
	vi.resetModules()
	queue = await import("./message-queue")
	await queue.processChatMessageQueue()
	expect(mocks.start).toHaveBeenCalledWith(
		expect.objectContaining({ messages: [], resumeJobIds: [job.id], goalResume: { id: goal.id, revision: 3 } }),
	)
	expect(new GoalStore(mocks.handle.db).jobs("a")).toMatchObject([{ id: job.id, status: "unknown" }])
	expect(mocks.handle.db.prepare("SELECT count(*) AS n FROM messages WHERE role='user'").get()).toEqual({ n: 0 })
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
	if (kind === "archived") mocks.handle.db.prepare("UPDATE sessions SET archived_at=1 WHERE id='a'").run()
	else
		mocks.handle.db
			.prepare("UPDATE sessions SET meta=json_set(meta,'$.privacy',json(?)) WHERE id='a'")
			.run(JSON.stringify({ private: true }))
	await queue.processChatMessageQueue()
	expect(mocks.start).not.toHaveBeenCalled()
})

it("discards a stale internal receipt after the goal was paused", async () => {
	const { goals, goal, jobs, job } = waitingGoal()
	jobs.finish(job.id, "succeeded", { ok: true, text: "Ready" })
	goals.update("a", goal.id, { status: "active" })
	mocks.handle.db
		.prepare("INSERT INTO chat_message_queue(request_id,session_id,content,options,created_at) VALUES(?,?,?,?,?)")
		.run(
			"old-goal",
			"a",
			JSON.stringify(textContent("")),
			JSON.stringify({ goalResume: { id: goal.id, revision: 3 } }),
			1,
		)
	goals.update("a", goal.id, { status: "paused", progress: "User paused before dispatch" })
	await queue.processChatMessageQueue()
	expect(mocks.start).not.toHaveBeenCalled()
	expect(mocks.handle.db.prepare("SELECT status FROM chat_message_queue WHERE request_id='old-goal'").get()).toEqual({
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
	expect(mocks.handle.db.prepare("SELECT count(*) AS count FROM messages").get()).toEqual({ count: 1 })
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
	expect(mocks.handle.db.prepare("SELECT count(*) AS count FROM messages").get()).toEqual({ count: 0 })
	expect(mocks.start).not.toHaveBeenCalled()
	expect(() => enqueue("different", "first")).toThrow(/different message/)
})

it("reports current processing phases and stops exposing them after completion", async () => {
	enqueue("phase visibility")
	expect(queue.listQueuedChatMessages("a")[0].phase).toBeNull()
	await queue.processChatMessageQueue()
	expect(queue.listQueuedChatMessages("a")[0].phase).toBe("preparing")
	runs[0].run.phase = "compacting"
	expect(queue.listQueuedChatMessages("a")[0].phase).toBe("compacting")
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
it("recovers queued work from the database after module restart without a browser", async () => {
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
	const messageId = mocks.handle.stmts.insertMessage.run(
		"a",
		"user",
		JSON.stringify(textContent("interrupted")),
		1,
	).lastInsertRowid
	mocks.handle.db
		.prepare("UPDATE chat_message_queue SET status = 'running', message_id = ?, run_id = 'lost-run' WHERE id = ?")
		.run(messageId, item.id)
	await queue.processChatMessageQueue()
	expect(mocks.handle.db.prepare("SELECT count(*) AS count FROM messages WHERE role = 'user'").get()).toEqual({
		count: 1,
	})
	expect(mocks.start).toHaveBeenCalledWith(
		expect.objectContaining({ messages: [expect.objectContaining({ id: messageId })] }),
	)
})
it("recognizes a completed run after a crash between run completion and queue bookkeeping", async () => {
	const item = enqueue("already done")
	mocks.handle.db
		.prepare(
			"INSERT INTO chat_run_records (id, title, ref_id, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
		)
		.run("finished", "title", "a", "running", 1, 1)
	mocks.handle.db.prepare("UPDATE chat_run_records SET status = 'done' WHERE id = 'finished'").run()
	mocks.handle.db
		.prepare("UPDATE chat_message_queue SET status = 'running', run_id = 'finished' WHERE id = ?")
		.run(item.id)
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
	mocks.handle.stmts.updateSessionArchive.run(1, 1, "a")
	await queue.processChatMessageQueue()
	expect(mocks.start).not.toHaveBeenCalled()
	mocks.handle.stmts.updateSessionArchive.run(null, 1, "a")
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
	expect(mocks.handle.db.prepare("SELECT count(*) AS count FROM messages WHERE role = 'user'").get()).toEqual({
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
		expect(mocks.start).toHaveBeenLastCalledWith(expect.objectContaining({ messages: [], resumeJobIds: ids }))
	}
	expect(mocks.handle.db.prepare("SELECT count(*) AS n FROM messages WHERE role='user'").get()).toEqual({ n: 1 })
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
	expect(mocks.start).toHaveBeenLastCalledWith(expect.objectContaining({ messages: [], resumeJobIds: [job.id] }))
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

it("recovers an interrupted queue after closing and reopening its SQLite file", async () => {
	const { createSessionsDb } = await import("../core/user-db")
	mocks.handle.db.close()
	diskDir = mkdtempSync(join(tmpdir(), "clara-queue-recovery-"))
	const path = join(diskDir, "sessions.sqlite")
	mocks.handle = createSessionsDb(path)
	mocks.handle.stmts.insertSession.run("a", "a", 1, 1, null)
	const item = enqueue("restart recovery")
	const id = mocks.handle.stmts.insertMessage.run(
		"a",
		"user",
		JSON.stringify(textContent("restart recovery")),
		1,
	).lastInsertRowid
	mocks.handle.db
		.prepare(
			"INSERT INTO chat_run_records (id, title, status, created_at, updated_at) VALUES ('interrupted', 'test', 'running', 1, 1)",
		)
		.run()
	mocks.handle.db
		.prepare(
			"UPDATE chat_message_queue SET status = 'running', message_id = ?, run_id = 'interrupted' WHERE id = ?",
		)
		.run(id, item.id)
	mocks.handle.db.close()
	mocks.handle = createSessionsDb(path)
	expect(mocks.handle.db.prepare("SELECT status FROM chat_run_records WHERE id = 'interrupted'").get()).toEqual({
		status: "interrupted",
	})
	await queue.processChatMessageQueue()
	expect(mocks.start).toHaveBeenCalledOnce()
	expect(mocks.handle.db.prepare("SELECT count(*) AS count FROM messages WHERE role = 'user'").get()).toEqual({
		count: 1,
	})
})

it("waits for interrupted durable wait jobs and resumes from their result without replaying the user request", async () => {
	const item = enqueue("send the email")
	const messageId = Number(
		mocks.handle.stmts.insertMessage.run("a", "user", JSON.stringify(textContent("send the email")), 1)
			.lastInsertRowid,
	)
	mocks.handle.db
		.prepare(
			"INSERT INTO chat_run_records(id,title,status,created_at,updated_at) VALUES ('origin','Origin','interrupted',1,1)",
		)
		.run()
	mocks.handle.db
		.prepare("UPDATE chat_message_queue SET status='running', message_id=?, run_id='origin' WHERE id=?")
		.run(messageId, item.id)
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
	expect(mocks.start).toHaveBeenCalledWith(expect.objectContaining({ messages: [], resumeJobIds: [job.id] }))
	expect(store.list()).toHaveLength(1)
	expect(mocks.handle.db.prepare("SELECT count(*) AS n FROM messages WHERE role='user'").get()).toEqual({ n: 1 })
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
	mocks.handle.db
		.prepare("UPDATE chat_message_queue SET status='running', run_id='resumed', options=? WHERE id=?")
		.run(JSON.stringify({ resumeJobIds: [job.id] }), item.id)
	await queue.processChatMessageQueue()
	expect(mocks.start).toHaveBeenCalledWith(expect.objectContaining({ messages: [], resumeJobIds: [job.id] }))
	expect(store.get(job.id)?.status).toBe("queued")
})

it("observes a pending external action across a disk restart without submitting it again", async () => {
	const { createSessionsDb } = await import("../core/user-db")
	mocks.handle.db.close()
	diskDir = mkdtempSync(join(tmpdir(), "clara-queue-job-recovery-"))
	const path = join(diskDir, "sessions.sqlite")
	mocks.handle = createSessionsDb(path)
	mocks.handle.stmts.insertSession.run("a", "a", 1, 1, null)
	const item = enqueue("send once")
	const messageId = Number(
		mocks.handle.stmts.insertMessage.run("a", "user", JSON.stringify(textContent("send once")), 1).lastInsertRowid,
	)
	mocks.handle.db
		.prepare(
			"INSERT INTO chat_run_records(id,title,status,created_at,updated_at) VALUES ('origin','Origin','running',1,1)",
		)
		.run()
	mocks.handle.db
		.prepare("UPDATE chat_message_queue SET status='running',message_id=?,run_id='origin' WHERE id=?")
		.run(messageId, item.id)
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
	mocks.handle = createSessionsDb(path)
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
		)
	} finally {
		await second.shutdown()
	}
})

it("reports active work even when no user queue receipt is visible", async () => {
	enqueue("goal turn")
	await queue.processChatMessageQueue()
	const run = runs[0].run
	Object.assign(run, { assistantMessageId: 42, phase: "compacting", steeringQueue: [], streamEvents: [] })
	mocks.handle.db
		.prepare("UPDATE chat_message_queue SET options=? WHERE session_id='a'")
		.run(JSON.stringify({ goalResume: { id: "goal" } }))
	expect(queue.getChatQueueState("a")).toEqual({
		messages: [],
		run: { id: run.id, assistantMessageId: 42, phase: "compacting" },
		pendingSteerIds: [],
	})
})

it("retains pending steering through compaction buffering and clears it after its delivery event", async () => {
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
