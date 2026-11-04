import { JobStorageError } from "./records"
import { closeJobFiles } from "./files"
import { testJobStore, corruptJobPayloads, patchJob, readJobStoreInFreshProcess } from "./test-support"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, expect, it, vi } from "vitest"
import { ToolJobStore, type ToolJob } from "./store"
import { ToolJobExecutor, type JobBackend } from "./executor"

const executors: ToolJobExecutor[] = []
const directories: string[] = []
function setup(backend: JobBackend, path = ":memory:", concurrency = 8) {
	const store = testJobStore(path)
	const executor = new ToolJobExecutor(store, backend, concurrency)
	executors.push(executor)
	return { store, executor }
}
function create(store: ToolJobStore, options: Partial<Pick<ToolJob, "callId" | "resources" | "dependencies">> = {}) {
	return store.create({
		name: "action",
		args: { value: 1 },
		callId: "call-1",
		owner: { userId: "user-1", sessionId: "chat", runId: "run", messageId: 1, workspace: "/tmp" },
		resources: [],
		dependencies: [],
		...options,
	})
}
function deferred<T>() {
	let resolve!: (value: T) => void
	const promise = new Promise<T>((done) => {
		resolve = done
	})
	return { promise, resolve }
}

it("retains an uncertain MCP failure as unknown without executing it again", async () => {
	const execute = vi.fn(() =>
		Promise.reject(
			Object.assign(new Error("MCP reply was lost; check the external outcome."), { outcomeUnknown: true }),
		),
	)
	const { store, executor } = setup({ execute })
	const job = create(store)
	await executor.tick()
	const result = await executor.wait(job.id, undefined, 2000)
	expect(result.status).toBe("unknown")
	expect(result.result).toMatchObject({ ok: false, data: { outcomeUnknown: true } })
	await executor.recover()
	await executor.tick()
	await settle()
	expect(execute).toHaveBeenCalledOnce()
})

it("keeps a thrown caller cancellation cancelled rather than failed", async () => {
	const execute = vi.fn(
		(_job: ToolJob, signal: AbortSignal) =>
			new Promise<{ ok: boolean; text: string }>((_, reject) =>
				signal.addEventListener("abort", () => reject(new Error("Caller cancelled")), { once: true }),
			),
	)
	const { store, executor } = setup({ execute })
	const job = create(store)
	await executor.tick()
	await vi.waitFor(() => expect(execute).toHaveBeenCalledOnce())
	const cancelled = await executor.cancel(job.id)
	expect(cancelled.status).toBe("cancelled")
	expect(cancelled.result?.data).toEqual({ cancelled: true })
})

it("retains a remote video's GPU reservation between polls and releases it on completion", async () => {
	let done = false
	const execute = vi.fn(() => Promise.resolve({ ok: true, text: "accepted" }))
	const { store, executor } = setup({
		execute,
		track: (job) => (job.callId === "video" ? [{ kind: "video", id: "remote" }] : []),
		holdPendingResources: (job) => job.external.some((external) => external.kind === "video"),
		poll: () => Promise.resolve(done ? { ok: true, text: "video completed" } : null),
	})
	const video = create(store, { callId: "video", resources: ["test:video-gpu"] })
	await executor.tick()
	await settle()
	expect(store.get(video.id)?.status).toBe("pending")
	const image = create(store, { callId: "image", resources: ["test:video-gpu"] })
	await executor.tick()
	await settle()
	expect(store.get(image.id)?.status).toBe("queued")
	expect(execute).toHaveBeenCalledOnce()
	done = true
	expect((await executor.wait(video.id, undefined, 2000)).status).toBe("succeeded")
	expect((await executor.wait(image.id, undefined, 2000)).status).toBe("succeeded")
})

it("restores a pending video's GPU reservation before starting another queued GPU job", async () => {
	const execute = vi.fn(() => Promise.resolve({ ok: true, text: "new generation" }))
	const { store, executor } = setup({
		execute,
		holdPendingResources: () => true,
		poll: () => Promise.resolve(null),
	})
	const waitingImage = create(store, { callId: "image", resources: ["test:recovered-video-gpu"] })
	const video = create(store, { callId: "video", resources: ["test:recovered-video-gpu"] })
	store.claim(video.id)
	store.pending(video.id, [{ kind: "video", id: "remote" }], { ok: true, text: "accepted" })
	await executor.recover()
	await settle()
	expect(store.get(waitingImage.id)?.status).toBe("queued")
	expect(execute).not.toHaveBeenCalled()
})
async function settle() {
	await new Promise((done) => setTimeout(done, 0))
}

it("keeps a pending job's poll delay until its next observation is due", async () => {
	vi.useFakeTimers()
	const execute = vi.fn(() => Promise.resolve({ ok: true, text: "Must not replay accepted work" }))
	const poll = vi.fn().mockResolvedValueOnce(null).mockResolvedValue({ ok: true, text: "Existing work finished" })
	const { store, executor } = setup({ execute, poll })
	try {
		const job = create(store)
		store.claim(job.id)
		store.pending(job.id, [{ kind: "workflow", id: job.id }], { ok: true, text: "Accepted" })
		await executor.tick()
		await vi.advanceTimersByTimeAsync(0)
		expect(poll).toHaveBeenCalledOnce()
		await vi.advanceTimersByTimeAsync(999)
		await executor.tick()
		await vi.advanceTimersByTimeAsync(0)
		expect(poll).toHaveBeenCalledOnce()
		await vi.advanceTimersByTimeAsync(1)
		await executor.tick()
		await vi.advanceTimersByTimeAsync(0)
		expect(poll).toHaveBeenCalledTimes(2)
		expect(store.get(job.id)).toMatchObject({ status: "succeeded", result: { text: "Existing work finished" } })
		expect(execute).not.toHaveBeenCalled()
	} finally {
		await executor.shutdown()
		vi.useRealTimers()
	}
})

it("lets a coordinator await child tools even with only one ordinary worker slot", async () => {
	const setupResult: ReturnType<typeof setup> = setup(
		{
			isCoordinator: (job) => job.callId === "coordinator",
			execute: async (job) => {
				if (job.callId !== "coordinator") return { ok: true, text: "child finished" }
				const child = create(setupResult.store, { callId: "child" })
				const completed = await setupResult.executor.wait(child.id)
				return completed.result!
			},
		},
		":memory:",
		1,
	)
	const { executor, store } = setupResult
	const job = create(store, { callId: "coordinator" })
	expect((await executor.wait(job.id, undefined, 1000)).result?.text).toBe("child finished")
})

it("recovers idempotent coordinator admission while marking an interrupted mutation unknown", async () => {
	const execute = vi.fn(() => Promise.resolve({ ok: true, text: "resumed" }))
	const { store, executor } = setup({ execute, canResume: (job) => job.callId === "coordinator" })
	const coordinator = create(store, { callId: "coordinator" })
	const mutation = create(store, { callId: "mutation" })
	store.claim(coordinator.id)
	store.claim(mutation.id)
	await executor.recover()
	expect((await executor.wait(coordinator.id)).status).toBe("succeeded")
	expect(store.get(mutation.id)?.status).toBe("unknown")
	expect(execute).toHaveBeenCalledOnce()
})

it("fails a child requiring its waiting ancestor's resource instead of deadlocking", async () => {
	const setupResult: ReturnType<typeof setup> = setup(
		{
			isCoordinator: (job) => job.callId === "coordinator",
			execute: async (job) => {
				if (job.callId !== "coordinator") throw new Error("Child must not execute")
				const child = setupResult.store.create({
					...job,
					callId: "child",
					resources: ["test:identity"],
					owner: { ...job.owner, parentJobId: job.id },
				})
				return (await setupResult.executor.wait(child.id)).result!
			},
		},
		":memory:",
		1,
	)
	const { executor, store } = setupResult
	const parent = create(store, { callId: "coordinator", resources: ["test:identity"] })
	expect((await executor.wait(parent.id, undefined, 1000)).result).toMatchObject({
		ok: false,
		text: expect.stringContaining("deadlock") as unknown,
	})
})
afterEach(async () => {
	for (const executor of executors.splice(0)) await executor.shutdown()
	for (const dir of directories.splice(0)) rmSync(dir, { recursive: true, force: true })
})

it("acknowledges durable work without awaiting execution and deduplicates its original call", async () => {
	const gate = deferred<{ ok: boolean; text: string }>()
	const execute = vi.fn(() => gate.promise)
	const { store, executor } = setup({ execute })
	const job = create(store)
	expect(create(store).id).toBe(job.id)
	await executor.tick()
	expect(store.get(job.id)?.status).toBe("running")
	expect(execute).toHaveBeenCalledOnce()
	let waited = false
	const waiting = executor.wait(job.id).then((result) => {
		waited = true
		return result
	})
	await settle()
	expect(waited).toBe(false)
	gate.resolve({ ok: true, text: "asset generated" })
	expect((await waiting).result?.text).toBe("asset generated")
	expect(store.failures()).toEqual([])
})

it("preserves accepted jobs on disk and refuses to repeat actions interrupted after they started", async () => {
	const dir = mkdtempSync(join(tmpdir(), "clara-jobs-"))
	directories.push(dir)
	const path = join(dir, "jobs")
	const first = setup({ execute: () => Promise.resolve({ ok: true, text: "sent" }) }, path)
	const queued = create(first.store)
	const started = create(first.store, { callId: "started" })
	first.store.claim(started.id)
	closeJobFiles(first.store.root)
	expect(readJobStoreInFreshProcess(first.store.root).jobs).toEqual(
		expect.arrayContaining([
			expect.objectContaining({ id: queued.id, status: "queued", args: { value: 1 } }),
			expect.objectContaining({ id: started.id, status: "running", args: { value: 1 } }),
		]),
	)
	const execute = vi.fn(() => Promise.resolve({ ok: true, text: "sent" }))
	const second = setup({ execute }, path)
	await second.executor.recover()
	await second.executor.wait(queued.id)
	expect(execute).toHaveBeenCalledOnce()
	expect(second.store.get(started.id)?.status).toBe("unknown")
	expect(second.store.failures().map((e) => e.jobId)).toEqual([started.id])
})

it("serializes a shared browser while allowing an unrelated job to proceed", async () => {
	const gate = deferred<{ ok: boolean; text: string }>()
	const calls: string[] = []
	const { store, executor } = setup({
		execute: async (job) => {
			calls.push(job.callId)
			return job.callId === "first" ? gate.promise : { ok: true, text: "done" }
		},
	})
	const first = create(store, { callId: "first", resources: ["host:firefox"] })
	const second = create(store, { callId: "second", resources: ["host:firefox"] })
	const independent = create(store, { callId: "other" })
	await executor.tick()
	await executor.wait(independent.id)
	expect(calls).toEqual(["first", "other"])
	expect(store.get(second.id)?.status).toBe("queued")
	gate.resolve({ ok: true, text: "navigated" })
	await executor.wait(first.id)
	await executor.wait(second.id)
	expect(calls).toEqual(["first", "other", "second"])
})

it("does not execute dependent mutations when their prerequisite fails", async () => {
	const execute = vi.fn(() => Promise.resolve({ ok: false, text: "generation failed" }))
	const { store, executor } = setup({ execute })
	const source = create(store)
	const edit = create(store, { callId: "edit", dependencies: [source.id] })
	await executor.wait(edit.id)
	expect(execute).toHaveBeenCalledOnce()
	expect(store.get(edit.id)?.result?.text).toContain("not executed")
	expect(store.failures()).toHaveLength(2)
	expect(() => create(store, { callId: "foreign", dependencies: ["another-user-job"] })).toThrow(
		/Unknown prerequisite/,
	)
})

it("retries result delivery without regenerating an asset and emits a failure only once", async () => {
	const execute = vi.fn(() => Promise.resolve({ ok: false, text: "rejected", data: { partialSuccess: true } }))
	const deliver = vi
		.fn()
		.mockRejectedValueOnce(new Error("attachment storage unavailable"))
		.mockResolvedValue(undefined)
	const log = vi.spyOn(console, "error").mockImplementation(() => undefined)
	const { store, executor } = setup({ execute, deliver })
	const job = create(store)
	await executor.wait(job.id)
	await settle()
	await executor.tick()
	expect(execute).toHaveBeenCalledOnce()
	expect(deliver).toHaveBeenCalledTimes(2)
	expect(store.get(job.id)?.deliveredAt).not.toBeNull()
	expect(store.failures()).toHaveLength(1)
	const claimed = store.claimFailures("chat", "continuation")
	expect(store.claimFailures("chat", "duplicate")).toHaveLength(0)
	store.ackFailures(
		claimed.map((e) => e.id),
		"continuation",
	)
	store.recoverFailures()
	expect(store.failures()).toEqual([])
	log.mockRestore()
})

it("tracks eventual device failure rather than treating successful enqueue as completion", async () => {
	const poll = vi.fn(() => Promise.resolve({ ok: false, text: "phone command expired" }))
	const { store, executor } = setup({
		execute: () => Promise.resolve({ ok: true, text: "queued" }),
		track: () => [{ kind: "sentinel_run", id: "command-1" }],
		poll,
	})
	const job = create(store)
	await executor.wait(job.id)
	expect(poll).toHaveBeenCalledOnce()
	expect(store.get(job.id)?.status).toBe("failed")
	expect(store.failures()).toHaveLength(1)
})

it("explicitly cancels a queued job without executing it", async () => {
	const execute = vi.fn(() => Promise.resolve({ ok: true, text: "done" }))
	const { store, executor } = setup({ execute })
	const job = create(store)
	expect((await executor.cancel(job.id)).status).toBe("cancelled")
	await executor.tick()
	expect(execute).not.toHaveBeenCalled()
	expect(store.failures()).toEqual([])
})

it("preserves an action that completed externally before cancellation could stop it", async () => {
	const { store, executor } = setup({
		execute: () => Promise.resolve({ ok: true, text: "queued" }),
		poll: () => Promise.resolve({ ok: true, text: "already executed" }),
		cancelExternal: () => Promise.resolve(),
	})
	const job = create(store)
	store.claim(job.id)
	store.pending(job.id, [{ kind: "sentinel_run", id: "command" }], { ok: true, text: "queued" })
	expect((await executor.cancel(job.id)).status).toBe("succeeded")
})

it.each(["sentinel_run", "video"] as const)("cancels a %s handle returned after cancellation started", async (kind) => {
	const gate = deferred<{ ok: boolean; text: string }>()
	const cancelExternal = vi.fn(() => Promise.resolve())
	const { store, executor } = setup({
		execute: () => gate.promise,
		track: () => [{ kind, id: "late-handle" }],
		poll: () => Promise.resolve({ ok: false, text: "Stopped", data: { command: { status: "cancelled" } } }),
		cancelExternal,
	})
	const job = create(store)
	await executor.tick()
	const cancelling = executor.cancel(job.id)
	gate.resolve({ ok: true, text: "Accepted" })
	expect((await cancelling).status).toBe("cancelled")
	expect(cancelExternal).toHaveBeenCalledWith(expect.objectContaining({ external: [{ kind, id: "late-handle" }] }))
	expect(store.failures()).toEqual([])
})

it("does not wake Clara for intentional cancellation observed by an in-flight poll", async () => {
	const gate = deferred<{ ok: boolean; text: string; data: { command: { status: string } } }>()
	const { store, executor } = setup({
		execute: () => Promise.resolve({ ok: true, text: "Accepted" }),
		poll: () => gate.promise,
		cancelExternal: () => Promise.resolve(),
	})
	const job = create(store)
	store.claim(job.id)
	store.pending(job.id, [{ kind: "sentinel_run", id: "external" }], { ok: true, text: "Accepted" })
	await executor.tick()
	const cancelling = executor.cancel(job.id)
	gate.resolve({ ok: false, text: "Stopped", data: { command: { status: "cancelled" } } })
	expect((await cancelling).status).toBe("cancelled")
	expect(store.failures()).toEqual([])
})

it("preserves a genuine failure racing with a cancellation request", async () => {
	const { store, executor } = setup({
		execute: () => Promise.resolve({ ok: true, text: "Accepted" }),
		poll: () => Promise.resolve({ ok: false, text: "Provider failed", data: { command: { status: "failed" } } }),
		cancelExternal: () => Promise.resolve(),
	})
	const job = create(store)
	store.claim(job.id)
	store.pending(job.id, [{ kind: "sentinel_run", id: "external" }], { ok: true, text: "Accepted" })
	expect((await executor.cancel(job.id)).status).toBe("failed")
	expect(store.failures()).toHaveLength(1)
})

it("restores cancellation intent after reopening the job ledger", async () => {
	const dir = mkdtempSync(join(tmpdir(), "clara-job-cancel-"))
	directories.push(dir)
	const path = join(dir, "jobs")
	const first = setup({ execute: () => Promise.resolve({ ok: true, text: "Unused" }) }, path)
	const job = create(first.store)
	first.store.claim(job.id)
	first.store.pending(job.id, [{ kind: "sentinel_run", id: "external" }], { ok: true, text: "Pending" })
	first.store.requestCancellation(job.id)
	closeJobFiles(first.store.root)
	expect(readJobStoreInFreshProcess(first.store.root).jobs).toContainEqual(
		expect.objectContaining({ id: job.id, status: "pending", cancelRequested: true }),
	)
	const cancelExternal = vi.fn(() => Promise.resolve())
	const execute = vi.fn(() => Promise.resolve({ ok: true, text: "Must not repeat" }))
	const second = setup(
		{
			execute,
			cancelExternal,
			poll: () => Promise.resolve({ ok: false, text: "Cancelled", data: { command: { status: "cancelled" } } }),
		},
		path,
	)
	await second.executor.recover()
	expect((await second.executor.wait(job.id)).status).toBe("cancelled")
	expect(cancelExternal).toHaveBeenCalledOnce()
	expect(execute).not.toHaveBeenCalled()
	expect(second.store.failures()).toEqual([])
})

it("requeues an unacknowledged failure after model failure with backoff", () => {
	const { store } = setup({ execute: () => Promise.resolve({ ok: true, text: "done" }) })
	const job = create(store)
	store.finish(job.id, "failed", { ok: false, text: "failed" })
	expect(store.claimFailures("chat", "continuation")).toHaveLength(1)
	store.releaseFailures("continuation")
	expect(store.failures()).toEqual([])
	expect(store.files.get(job.id)?.event).toMatchObject({
		status: "queued",
		attempts: 1,
		nextAttemptAt: expect.any(Number) as unknown,
	})
})

it("polls, checks dependencies and shuts down without reading historical payloads", async () => {
	const execute = vi.fn(() => Promise.resolve({ ok: true, text: "Child finished" }))
	const { store, executor } = setup({
		execute,
		canStart: (job) => job.callId !== "held",
		deliver: () => Promise.resolve(),
	})
	const history = create(store, { callId: "history" })
	store.finish(history.id, "succeeded", { ok: true, text: "Historical result" })
	patchJob(store, history.id, { deliveredAt: Date.now() })
	corruptJobPayloads(store, history.id)
	const held = create(store, { callId: "held" })
	corruptJobPayloads(store, held.id)
	const child = create(store, { callId: "child", dependencies: [history.id] })
	await executor.tick()
	expect((await executor.wait(child.id)).result?.text).toBe("Child finished")
	expect(execute).toHaveBeenCalledOnce()
	expect(store.getMetadata(held.id)?.status).toBe("queued")
	await expect(executor.shutdown()).resolves.toBeUndefined()
})

it.each(["run_playbook", "generate_image", "edit_image", "generate_video", "image_render", "video_render"])(
	"retains accepted %s work across graceful shutdown and resumes the same identity",
	async (name) => {
		const first = setup({
			execute: (_job, signal) =>
				new Promise((_resolve, reject) =>
					signal.addEventListener(
						"abort",
						() => reject(signal.reason instanceof Error ? signal.reason : new Error("Aborted")),
						{ once: true },
					),
				),
			canResume: (job) => job.name === name,
		})
		const job = first.store.create({
			name,
			args: { playbook_id: "capture" },
			callId: "capture",
			owner: { userId: "user-1", sessionId: "chat", runId: "run", messageId: 1, workspace: "/tmp" },
			resources: [],
			dependencies: [],
		})
		await first.executor.tick()
		await settle()
		await first.executor.shutdown()
		expect(first.store.get(job.id)?.status).toBe("running")
		const execute = vi.fn(() => Promise.resolve({ ok: true, text: "Original durable capture completed" }))
		const resumed = new ToolJobExecutor(first.store, { execute, canResume: (item) => item.name === name })
		executors.push(resumed)
		await resumed.recover()
		expect((await resumed.wait(job.id)).result?.text).toBe("Original durable capture completed")
		expect(execute).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({ id: job.id }),
			expect.any(AbortSignal),
		)
	},
)

it("releases a completed video's GPU during publication recovery and preserves that receipt across restart", async () => {
	vi.useFakeTimers()
	let publicationBlocked = true
	const execute = vi.fn(() => Promise.resolve({ ok: true, text: "Accepted" }))
	let store: ToolJobStore
	const backend: JobBackend = {
		execute,
		track: (job) => (job.callId === "video" ? [{ kind: "video", id: "rendered" }] : []),
		holdPendingResources: (job) => job.external.some((e) => e.kind === "video" && !e.metadata?.receipt),
		poll: (job) => {
			if (!job.external[0].metadata?.receipt)
				store.pending(
					job.id,
					[{ kind: "video", id: "rendered", metadata: { receipt: { id: "rendered", status: "succeeded" } } }],
					{ ok: true, text: "Saving rendered media" },
				)
			if (publicationBlocked) throw new JobStorageError("Disk unavailable")
			return Promise.resolve({ ok: true, text: "Saved existing video" })
		},
	}
	try {
		const setupResult = setup(backend)
		store = setupResult.store
		const video = create(store, { callId: "video", resources: ["test:video-publication-gpu"] })
		await setupResult.executor.tick()
		await vi.advanceTimersByTimeAsync(0)
		expect(store.getMetadata(video.id)).toMatchObject({
			status: "pending",
			external: [{ metadata: { receipt: { status: "succeeded" } } }],
		})
		expect(
			readJobStoreInFreshProcess(store.files.root).jobs.find((j) => j.id === video.id)?.external[0].metadata
				?.receipt,
		).toEqual({ id: "rendered", status: "succeeded" })
		await setupResult.executor.shutdown()
		const resumed = new ToolJobExecutor(new ToolJobStore(store.files.root), backend)
		executors.push(resumed)
		await resumed.recover(false)
		const image = create(store, { callId: "image", resources: ["test:video-publication-gpu"] })
		await resumed.tick()
		await vi.advanceTimersByTimeAsync(0)
		expect(store.getMetadata(image.id)?.status).toBe("succeeded")
		expect(store.getMetadata(video.id)?.status).toBe("pending")
		publicationBlocked = false
		await vi.advanceTimersByTimeAsync(3000)
		await resumed.tick()
		await vi.advanceTimersByTimeAsync(0)
		expect(store.getMetadata(video.id)?.status).toBe("succeeded")
		expect(execute).toHaveBeenCalledTimes(2)
	} finally {
		vi.useRealTimers()
	}
})
