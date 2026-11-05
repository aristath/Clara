import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { execFileSync } from "node:child_process"
import { resolve } from "node:path"
import { renameSync } from "node:fs"
const fault = vi.hoisted(() => ({ command: "", remaining: 0 }))
vi.mock("../../chat/conversation-engine.ts", async (original) => {
	const actual = await original<typeof import("../../chat/conversation-engine.ts")>()
	const query = <T>(request: Record<string, unknown>): T => {
		const value = actual.conversationQuery<T>(request)
		if ((request.method === fault.command || request.command === fault.command) && fault.remaining-- > 0) {
			const row = execFileSync("ps", ["--ppid", String(process.pid), "-o", "pid=,args="], { encoding: "utf8" })
				.split("\n")
				.find((line) => line.trim().endsWith(resolve(".bin/conversations")))
			expect(row).toBeDefined()
			process.kill(Number(row!.trim().split(/\s+/)[0]), "SIGKILL")
			actual.conversationQuery(request)
			throw new Error("Killed worker returned a reply")
		}
		return value
	}
	return { ...actual, conversationQuery: Object.assign(query, { async: actual.conversationQuery.async }) }
})
import { ToolJobExecutor } from "./executor"
import { testJobStore, readJobStoreInFreshProcess } from "./test-support"
import type { ToolJobStore, ToolJob, ToolJobMetadata } from "./store"
const executors: ToolJobExecutor[] = []
beforeEach(() => {
	fault.command = ""
	fault.remaining = 0
})
afterEach(async () => {
	for (const executor of executors.splice(0)) await executor.shutdown()
	vi.restoreAllMocks()
	vi.useRealTimers()
})
function create(store: ToolJobStore, callId: string, extra: Partial<ToolJob> = {}) {
	return store.create({
		name: "controlled",
		args: {},
		callId,
		owner: { userId: "user-1", sessionId: "chat", runId: "run", messageId: 1, workspace: "/fixture" },
		resources: ["recovery:browser"],
		dependencies: [],
		...extra,
	})
}
it("retains an active execution and resource lease after a genuinely lost planning reply", async () => {
	let complete!: () => void
	const held = new Promise<{ ok: boolean; text: string }>((done) => {
		complete = () => done({ ok: true, text: "first" })
	})
	const execute = vi.fn((job: ToolJob) =>
		job.callId === "first" ? held : Promise.resolve({ ok: true, text: "second" }),
	)
	const store = testJobStore(),
		executor = new ToolJobExecutor(store, { execute })
	executors.push(executor)
	const first = create(store, "first")
	await executor.tick()
	await vi.waitFor(() => expect(execute).toHaveBeenCalledOnce())
	const second = create(store, "second")
	fault.command = "runtimePlan"
	fault.remaining = 1
	await executor.tick()
	expect(execute).toHaveBeenCalledOnce()
	expect(store.getMetadata(second.id)?.status).toBe("queued")
	complete()
	expect((await executor.wait(first.id, undefined, 2000)).status).toBe("succeeded")
	expect((await executor.wait(second.id, undefined, 2000)).status).toBe("succeeded")
	expect(execute).toHaveBeenCalledTimes(2)
})
it("recovers a genuinely lost admission reply before invoking its callback once", async () => {
	const execute = vi.fn(() => Promise.resolve({ ok: true, text: "controlled" }))
	const store = testJobStore(),
		executor = new ToolJobExecutor(store, { execute })
	executors.push(executor)
	const job = create(store, "admission")
	vi.spyOn(console, "error").mockImplementation(() => undefined)
	fault.command = "schedule"
	fault.remaining = 1
	await executor.tick()
	await executor.recover()
	const result = await executor.wait(job.id, undefined, 2000)
	expect(result.status).toBe("succeeded")
	expect(execute).toHaveBeenCalledOnce()
})

it("releases a completed job's resource after repeated calculation-worker loss during release", async () => {
	const execute = vi.fn((job: ToolJob) => {
		if (job.callId === "first") {
			fault.command = "release"
			fault.remaining = 2
		}
		return Promise.resolve({ ok: true, text: job.callId })
	})
	const warning = vi.spyOn(console, "error").mockImplementation(() => undefined)
	const store = testJobStore(),
		executor = new ToolJobExecutor(store, { execute })
	executors.push(executor)
	const first = create(store, "first")
	expect((await executor.wait(first.id, undefined, 2000)).status).toBe("succeeded")
	await vi.waitFor(() => expect(warning).toHaveBeenCalled())
	const second = create(store, "second")
	expect((await executor.wait(second.id, undefined, 4000)).status).toBe("succeeded")
	expect(execute).toHaveBeenCalledTimes(2)
})

it("retains a returned outcome through shutdown until its original storage is repaired", async () => {
	vi.useFakeTimers()
	const warning = vi.spyOn(console, "error").mockImplementation(() => undefined)
	let complete!: (value: { ok: boolean; text: string }) => void
	const execute = vi.fn(
		() =>
			new Promise<{ ok: boolean; text: string }>((resolve) => {
				complete = resolve
			}),
	)
	const store = testJobStore(),
		executor = new ToolJobExecutor(store, { execute })
	executors.push(executor)
	const job = create(store, "shutdown")
	await executor.tick()
	await vi.advanceTimersByTimeAsync(0)
	const held = store.files.chats + ".held"
	renameSync(store.files.chats, held)
	let stopped = false
	const stopping = executor.shutdown().then(() => {
		stopped = true
	})
	try {
		complete({ ok: true, text: "already completed" })
		await vi.advanceTimersByTimeAsync(0)
		expect(warning).toHaveBeenCalled()
		expect(stopped).toBe(false)
	} finally {
		renameSync(held, store.files.chats)
	}
	await vi.advanceTimersByTimeAsync(3000)
	await stopping
	vi.useRealTimers()
	expect(readJobStoreInFreshProcess(store.root).jobs).toContainEqual(
		expect.objectContaining({
			id: job.id,
			status: "succeeded",
			result: { ok: true, text: "already completed" },
		}),
	)
	expect(execute).toHaveBeenCalledOnce()
})

it("retries outcome classification after repeated worker loss without repeating the action", async () => {
	vi.useFakeTimers()
	const warning = vi.spyOn(console, "error").mockImplementation(() => undefined)
	const execute = vi.fn((job: ToolJob) => {
		if (job.callId === "accepted") {
			fault.command = "outcome"
			fault.remaining = 2
			return Promise.resolve(JSON.stringify({ request_id: "accepted-once" }))
		}
		return Promise.resolve({ ok: true, text: "healthy" })
	})
	const poll = vi.fn(() => Promise.resolve(null))
	const store = testJobStore(),
		executor = new ToolJobExecutor(store, { execute, poll }, 1)
	executors.push(executor)
	const job = create(store, "accepted", { name: "mcp__sentinel__ai_research_run" })
	await executor.tick()
	await vi.advanceTimersByTimeAsync(0)
	expect(warning).toHaveBeenCalled()
	expect(store.getMetadata(job.id)?.status).toBe("running")
	const healthy = create(store, "healthy", { resources: [] })
	await executor.tick()
	await vi.advanceTimersByTimeAsync(0)
	expect(store.getMetadata(healthy.id)?.status).toBe("succeeded")
	await vi.advanceTimersByTimeAsync(3000)
	expect(store.get(job.id)).toMatchObject({
		status: "pending",
		external: [{ kind: "sentinel_run", id: "accepted-once" }],
	})
	expect(execute.mock.calls.filter(([called]) => called.id === job.id)).toHaveLength(1)
	expect(execute).toHaveBeenCalledTimes(2)
	vi.useRealTimers()
})

it("retries a failed local delivery acknowledgement without delivering an accepted result again", async () => {
	const warning = vi.spyOn(console, "error").mockImplementation(() => undefined)
	const store = testJobStore()
	const held = store.files.chats + ".held"
	const deliver = vi.fn(() => {
		renameSync(store.files.chats, held)
		return Promise.resolve(true)
	})
	const executor = new ToolJobExecutor(store, { execute: () => Promise.resolve({ ok: true, text: "done" }), deliver })
	executors.push(executor)
	const job = create(store, "delivery")
	store.claim(job.id)
	store.finish(job.id, "succeeded", { ok: true, text: "already executed" })
	try {
		await executor.tick()
		expect(warning).toHaveBeenCalled()
		expect(deliver).toHaveBeenCalledOnce()
	} finally {
		renameSync(held, store.files.chats)
	}
	await executor.tick()
	expect(deliver).toHaveBeenCalledOnce()
	expect(store.undelivered()).toEqual([])
})

it("preserves cancellation while reconciling a genuinely lost admission reply", async () => {
	vi.useFakeTimers()
	vi.spyOn(console, "error").mockImplementation(() => undefined)
	const execute = vi.fn(() => Promise.resolve({ ok: true, text: "must not execute" }))
	const store = testJobStore(),
		executor = new ToolJobExecutor(store, { execute })
	executors.push(executor)
	const job = create(store, "cancel-admission")
	fault.command = "schedule"
	fault.remaining = 2
	await executor.tick()
	const cancelling = executor.cancel(job.id)
	await vi.advanceTimersByTimeAsync(3000)
	expect((await cancelling).status).toBe("cancelled")
	expect(execute).not.toHaveBeenCalled()
})

it("does not redeliver after the actual worker exits with a published acknowledgement", async () => {
	vi.spyOn(console, "error").mockImplementation(() => undefined)
	const store = testJobStore()
	const deliver = vi.fn(() => {
		fault.command = "markDelivered"
		fault.remaining = 1
		return Promise.resolve(true)
	})
	const executor = new ToolJobExecutor(store, {
		execute: () => Promise.resolve({ ok: true, text: "unused" }),
		deliver,
	})
	executors.push(executor)
	const job = create(store, "lost-delivery")
	store.claim(job.id)
	store.finish(job.id, "succeeded", { ok: true, text: "executed once" })
	await executor.tick()
	expect(fault.remaining).toBe(0)
	await executor.tick()
	expect(deliver).toHaveBeenCalledOnce()
	expect(store.undelivered()).toEqual([])
})

it("reconciles a genuinely lost completion reply without executing the action again", async () => {
	vi.useFakeTimers()
	vi.spyOn(console, "error").mockImplementation(() => undefined)
	const execute = vi.fn(() => {
		fault.command = "complete"
		fault.remaining = 1
		return Promise.resolve({ ok: true, text: "published once" })
	})
	const store = testJobStore()
	const deliver = vi.fn((job: ToolJobMetadata) => {
		expect(store.getResult(job.id)).toEqual({ ok: true, text: "published once" })
		return Promise.resolve(true)
	})
	const executor = new ToolJobExecutor(store, { execute, deliver })
	executors.push(executor)
	const job = create(store, "completion", { owner: { userId: "user-1", runId: "run", workspace: "/fixture" } })
	await executor.tick()
	await vi.advanceTimersByTimeAsync(0)
	expect(fault.remaining).toBe(0)
	await executor.recover()
	expect(deliver).not.toHaveBeenCalled()
	expect(readJobStoreInFreshProcess(store.root).jobs).toContainEqual(
		expect.objectContaining({
			id: job.id,
			status: "succeeded",
			result: { ok: true, text: "published once" },
		}),
	)
	await vi.advanceTimersByTimeAsync(3000)
	expect(deliver).toHaveBeenCalledOnce()
	expect(execute).toHaveBeenCalledOnce()
	vi.useRealTimers()
	expect(readJobStoreInFreshProcess(store.root).jobs).toEqual([])
})
