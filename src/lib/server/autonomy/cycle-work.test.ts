import { afterEach, expect, it, vi } from "vitest"
import { runWithUserContext } from "../core/users"
import { chatStore } from "../chat/file-store"
import { fixtureRunRecord } from "../chat/file-test-support"
import { createPersistentChatRun, finishRun } from "../chat/run-state"
import { updateQueueRecord } from "../chat/queue-store"
import { fixtureQueueRecord } from "../chat/file-test-support"
import { getToolJobStore } from "../tools/jobs/runtime-store"
import { ensureAutonomySession } from "./sessions.test-support"
import { cycleCompletedAt } from "./cycle-work.test-support"

afterEach(() => vi.useRealTimers())
it("waits for live chat, async tool work, result delivery, and ordinary continuations before anchoring rest", async () => {
	vi.useFakeTimers()
	vi.setSystemTime(100000)
	await runWithUserContext("clara", async () => {
		const scope = { kind: "generic" as const, userId: "clara" }
		const sessionId = ensureAutonomySession("generic", "clara")
		const run = await createPersistentChatRun(sessionId)
		const cycle = { runId: run.id, startedAt: run.createdAt, requests: [] }
		expect(cycleCompletedAt(scope, cycle)).toBeNull()
		const jobs = getToolJobStore()
		const job = jobs.create({
			name: "read_doc",
			args: { path: "autonomy.md" },
			callId: "async-job",
			owner: { userId: "clara", runId: run.id, sessionId, workspace: "/tmp" },
			resources: [],
			dependencies: [],
		})
		await finishRun(run, "done")
		expect(cycleCompletedAt(scope, cycle)).toBeNull()
		vi.setSystemTime(120000)
		jobs.finish(job.id, "succeeded", { ok: true, text: "done" })
		expect(cycleCompletedAt(scope, cycle)).toBeNull()
		jobs.markDelivered(job.id)
		expect(cycleCompletedAt(scope, cycle)).toBe(120000)
		const queued = fixtureQueueRecord({
			request_id: "resume-check",
			session_id: sessionId,
			content: "",
			options: "{}",
			status: "queued",
			message_id: null,
			run_id: null,
			error: null,
			created_at: 120000,
		})
		expect(cycleCompletedAt(scope, cycle)).toBeNull()
		updateQueueRecord(queued.id, { status: "done" })
		const resumed = await createPersistentChatRun(sessionId)
		expect(cycleCompletedAt(scope, cycle)).toBeNull()
		vi.setSystemTime(130000)
		await finishRun(resumed, "done")
		expect(cycleCompletedAt(scope, cycle)).toBe(130000)
	})
})

it("follows interrupted-record recovery without replaying a cycle or modifying its transcript", () => {
	vi.useFakeTimers()
	vi.setSystemTime(200000)
	runWithUserContext("user-1", () => {
		const scope = { kind: "user" as const, userId: "user-1" }
		const sessionId = ensureAutonomySession("user", "user-1")
		fixtureRunRecord(chatStore(), "abandoned", "interrupted", sessionId, "running", 100000, 100000)
		expect(cycleCompletedAt(scope, { runId: "abandoned", startedAt: 100000, requests: [] })).toBe(200000)
		expect(chatStore().messages(sessionId)).toHaveLength(0)
	})
})

it("tracks unfinished work in the new conversation after a long rest", async () => {
	vi.useFakeTimers()
	vi.setSystemTime(100000)
	await runWithUserContext("clara", async () => {
		const old = ensureAutonomySession("generic", "clara")
		vi.setSystemTime(6 * 60 * 60 * 1000)
		const sessionId = ensureAutonomySession("generic", "clara", Date.now(), chatStore(), 100000)
		expect(sessionId).not.toBe(old)
		const scope = { kind: "generic" as const, userId: "clara" }
		const run = await createPersistentChatRun(sessionId)
		const cycle = { runId: run.id, startedAt: run.createdAt, requests: [] }
		expect(cycleCompletedAt(scope, cycle)).toBeNull()
		vi.advanceTimersByTime(1000)
		await finishRun(run, "done")
		expect(cycleCompletedAt(scope, cycle)).toBe(Date.now())
	})
})

it("observes unfinished work in the matching topic rather than another autonomy conversation", async () => {
	vi.useFakeTimers()
	vi.setSystemTime(100000)
	await runWithUserContext("clara", async () => {
		const garden = { kind: "generic" as const, userId: "clara", topic: "garden.md" }
		const news = { ...garden, topic: "news.md" }
		ensureAutonomySession("generic", "clara", Date.now(), chatStore(), undefined, garden.topic)
		const session = ensureAutonomySession("generic", "clara", Date.now(), chatStore(), undefined, news.topic)
		const run = await createPersistentChatRun(session)
		const cycle = { runId: run.id, startedAt: run.createdAt, requests: [] }
		expect(cycleCompletedAt(garden, cycle)).toBe(Date.now())
		expect(cycleCompletedAt(news, cycle)).toBeNull()
		await finishRun(run, "done")
		expect(cycleCompletedAt(news, cycle)).toBe(Date.now())
	})
})
