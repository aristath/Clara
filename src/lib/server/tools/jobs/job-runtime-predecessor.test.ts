import { beforeEach, afterEach, afterAll, expect, it, vi } from "vitest"
import predecessor from "../../../../../packages/conversations/testdata/job-runtime-predecessor.json"
import { ToolJobExecutor, type JobBackend } from "./executor"
import { testJobStore } from "./test-support"
import type { ToolJobStore, ToolJob } from "./store"
import type { ToolResult } from "../types"

const observations: Record<string, unknown> = {}
const running: ToolJobExecutor[] = []
beforeEach(() => {
	vi.useFakeTimers()
	vi.setSystemTime(1700000000000)
})
afterEach(async () => {
	for (const executor of running.splice(0)) await executor.shutdown()
	vi.useRealTimers()
})
afterAll(() => expect(observations).toEqual(predecessor))
function setup(backend: JobBackend, concurrency = 8) {
	const store = testJobStore()
	const executor = new ToolJobExecutor(store, backend, concurrency)
	running.push(executor)
	return { store, executor }
}
function create(store: ToolJobStore, callId: string, extra: Partial<ToolJob> = {}) {
	return store.create({
		name: "action",
		args: { value: callId },
		callId,
		owner: { userId: "user-1", sessionId: "chat", runId: "run", messageId: 1, workspace: "/fixture" },
		resources: [],
		dependencies: [],
		...extra,
	})
}
function snapshot(store: ToolJobStore) {
	return store.listMetadata().map((job) => ({
		callId: job.callId,
		status: job.status,
		cancelRequested: job.cancelRequested,
		external: job.external,
		result: store.getResult(job.id),
	}))
}
const flush = () => vi.advanceTimersByTimeAsync(0)
function deferred() {
	let resolve!: (value: ToolResult) => void
	const promise = new Promise<ToolResult>((done) => {
		resolve = done
	})
	return { promise, done: () => resolve({ ok: true, text: "completed" }) }
}

it("captures queue ordering, concurrency and resource exclusion", async () => {
	const events: string[] = [],
		held = { first: deferred(), second: deferred(), independent: deferred() }
	const { store, executor } = setup(
		{
			execute: (job) => {
				events.push(job.callId)
				return held[job.callId as keyof typeof held].promise
			},
		},
		2,
	)
	create(store, "first", { resources: ["capture:browser"] })
	create(store, "second", { resources: ["capture:browser"] })
	create(store, "independent")
	await executor.tick()
	await flush()
	const started = snapshot(store)
	held.first.done()
	await flush()
	const released = snapshot(store)
	held.second.done()
	held.independent.done()
	await flush()
	observations.concurrency = { events, started, released, finished: snapshot(store) }
	expect(events).toEqual(["first", "independent", "second"])
})

it("captures host-wide resource ownership across independent profile stores", async () => {
	const held = deferred(),
		events: string[] = []
	const first = setup({
		execute: () => {
			events.push("first")
			return held.promise
		},
	})
	const second = setup({
		execute: () => {
			events.push("second")
			return Promise.resolve({ ok: true, text: "second" })
		},
	})
	create(first.store, "first", { resources: ["capture:shared-gpu"] })
	create(second.store, "second", { resources: ["capture:shared-gpu"] })
	await first.executor.tick()
	await second.executor.tick()
	await flush()
	const blocked = snapshot(second.store)
	held.done()
	await flush()
	await second.executor.tick()
	await flush()
	observations.crossProfile = { events, blocked, finished: snapshot(second.store) }
	expect(events).toEqual(["first", "second"])
})

it("captures pending poll timing and absence of repeated execution", async () => {
	let polls = 0,
		executions = 0
	const { store, executor } = setup({
		execute: () => {
			executions++
			return Promise.resolve({ ok: true, text: "accepted" })
		},
		track: () => [{ kind: "video", id: "remote" }],
		poll: () => {
			polls++
			return Promise.resolve(polls === 2 ? { ok: true, text: "remote completed" } : null)
		},
	})
	create(store, "video", { resources: ["capture:video"] })
	await executor.tick()
	await flush()
	const pending = snapshot(store)
	await vi.advanceTimersByTimeAsync(999)
	await executor.tick()
	await flush()
	const beforeDue = polls
	await vi.advanceTimersByTimeAsync(1)
	await executor.tick()
	await flush()
	observations.polling = { executions, polls, beforeDue, pending, finished: snapshot(store) }
	expect(executions).toBe(1)
	expect(polls).toBe(2)
})

it("captures resumable, uncertain, paused and failed-dependency recovery", async () => {
	const events: string[] = []
	const { store, executor } = setup({
		execute: (job) => {
			events.push(job.callId)
			return Promise.resolve({ ok: true, text: "resumed" })
		},
	})
	const resume = create(store, "resume", { name: "spawn_agent" }),
		unknown = create(store, "unknown"),
		paused = create(store, "paused", { name: "memory_create" })
	for (const job of [resume, unknown, paused]) store.claim(job.id)
	create(store, "dependent", { dependencies: [unknown.id] })
	await executor.recover()
	await flush()
	observations.recovery = { events, jobs: snapshot(store) }
	expect(events).toEqual(["resume"])
})

it("captures queued cancellation and preservation of uninterruptible successful effects", async () => {
	const held = deferred(),
		events: string[] = []
	const { store, executor } = setup({
		execute: (job) => {
			events.push(job.callId)
			return held.promise
		},
	})
	const queued = create(store, "queued")
	const cancelled = await executor.cancel(queued.id)
	const job = create(store, "uninterruptible")
	await executor.tick()
	await flush()
	const stopping = executor.cancel(job.id)
	held.done()
	await stopping
	await flush()
	observations.cancellation = {
		events,
		queued: { status: cancelled.status, result: cancelled.result },
		jobs: snapshot(store),
	}
	expect(events).toEqual(["uninterruptible"])
})

it("captures delivery retry without repeating a completed callback", async () => {
	let executions = 0,
		attempts = 0
	const warning = vi.spyOn(console, "error").mockImplementation(() => undefined)
	try {
		const { store, executor } = setup({
			execute: () => {
				executions++
				return Promise.resolve({ ok: true, text: "saved output" })
			},
			deliver: () => {
				attempts++
				if (attempts === 1) throw new Error("controlled projection failure")
				return Promise.resolve()
			},
		})
		create(store, "delivery")
		await executor.tick()
		await flush()
		await executor.tick()
		await flush()
		observations.delivery = { executions, attempts, undelivered: store.undelivered().length }
		expect(executions).toBe(1)
		expect(attempts).toBe(2)
	} finally {
		warning.mockRestore()
	}
})
