import { afterEach, expect, it, vi } from "vitest"
import { existsSync, readFileSync, writeFileSync, readdirSync, lstatSync, symlinkSync } from "node:fs"
import { join } from "node:path"
import { ToolJobStore } from "./store"
import { testJobStore } from "./test-support"
import { closeJobFiles, jobResourceStateAvailable } from "./files"
import { ToolJobExecutor } from "./executor"
import * as atomic from "../../files/atomic"
afterEach(() => {
	vi.restoreAllMocks()
	closeJobFiles()
})
const input = (callId = "call", resources: string[] = []) => ({
	name: "generate_image",
	args: { prompt: "same identity" },
	mode: "async" as const,
	callId,
	owner: { userId: "user-1", sessionId: "chat", runId: "run", workspace: "/tmp" },
	resources,
	dependencies: [],
})
const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 0))
it("recovers a terminal result and its failure event together after interrupted materialization", () => {
	const store = testJobStore(),
		job = store.create(input())
	const original = atomic.writeAtomicFile
	const spy = vi.spyOn(atomic, "writeAtomicFile").mockImplementation((path, ...args) => {
		if (path.includes("result.json")) throw new Error("disk temporarily unavailable")
		return original(path, ...args)
	})
	store.finish(job.id, "failed", { ok: false, text: "Saved exact failure" })
	expect(existsSync(join(store.files.directory(job.id), "operation.json"))).toBe(true)
	closeJobFiles(store.root)
	const reopened = new ToolJobStore(store.root)
	expect(reopened.getResult(job.id)?.text).toBe("Saved exact failure")
	expect(reopened.failures()).toHaveLength(1)
	spy.mockRestore()
	reopened.files.recover()
	expect(existsSync(join(reopened.files.directory(job.id), "operation.json"))).toBe(false)
	expect(reopened.get(job.id)?.status).toBe("failed")
	expect(reopened.failures()).toHaveLength(1)
})
it("does not execute until admission payloads can be materialized, and never duplicates the accepted call", async () => {
	const store = testJobStore(),
		execute = vi.fn(() => Promise.resolve({ ok: true, text: "one image" }))
	const original = atomic.writeAtomicFile
	const spy = vi.spyOn(atomic, "writeAtomicFile").mockImplementation((path, ...args) => {
		if (path.includes("args.json")) throw new Error("temporary write failure")
		return original(path, ...args)
	})
	const job = store.create(input())
	expect(store.create(input()).id).toBe(job.id)
	const executor = new ToolJobExecutor(store, { execute })
	await executor.tick()
	await settle()
	expect(execute).not.toHaveBeenCalled()
	spy.mockRestore()
	store.files.recover()
	expect((await executor.wait(job.id, undefined, 1000)).result?.text).toBe("one image")
	expect(execute).toHaveBeenCalledOnce()
	await executor.shutdown()
})
it("isolates unreadable jobs while withholding resource-consuming work until reservations are known", async () => {
	const store = testJobStore(),
		broken = store.create(input("broken", ["gpu"])),
		free = store.create(input("free")),
		gpu = store.create(input("gpu", ["gpu"]))
	const path = join(store.files.directory(broken.id), "meta.json"),
		saved = readFileSync(path, "utf8")
	for (const suffix of ["", ".bak"]) writeFileSync(path + suffix, "damaged")
	closeJobFiles(store.root)
	const reopened = new ToolJobStore(store.root),
		execute = vi.fn(() => Promise.resolve({ ok: true, text: "done" })),
		executor = new ToolJobExecutor(reopened, { execute })
	await executor.tick()
	await settle()
	expect(reopened.getMetadata(free.id)?.status).toBe("succeeded")
	expect(reopened.getMetadata(gpu.id)?.status).toBe("queued")
	expect(jobResourceStateAvailable()).toBe(false)
	expect(() => reopened.sessionJobs("chat")).toThrow("inventory")
	for (const suffix of ["", ".bak"]) writeFileSync(path + suffix, saved)
	reopened.files.recover()
	expect(jobResourceStateAvailable()).toBe(true)
	await executor.wait(broken.id, undefined, 1000)
	await executor.wait(gpu.id, undefined, 1000)
	expect(execute).toHaveBeenCalledTimes(3)
	await executor.shutdown()
})
it("retries an unreadable payload before execution without stranding a claimed job", async () => {
	const store = testJobStore(),
		job = store.create(input()),
		path = join(store.files.directory(job.id), "args.json"),
		saved = readFileSync(path, "utf8")
	for (const suffix of ["", ".bak"]) writeFileSync(path + suffix, "damaged")
	const execute = vi.fn(() => Promise.resolve({ ok: true, text: "once" })),
		executor = new ToolJobExecutor(store, { execute })
	await executor.tick()
	await settle()
	expect(store.getMetadata(job.id)?.status).toBe("queued")
	expect(execute).not.toHaveBeenCalled()
	for (const suffix of ["", ".bak"]) writeFileSync(path + suffix, saved)
	const now = Date.now()
	vi.spyOn(Date, "now").mockReturnValue(now + 4000)
	expect((await executor.wait(job.id, undefined, 1000)).status).toBe("succeeded")
	expect(execute).toHaveBeenCalledOnce()
	await executor.shutdown()
})
it("preserves damaged copies, refuses ambiguous equal-version copies, and enforces private files", () => {
	const store = testJobStore(),
		job = store.create(input()),
		path = join(store.files.directory(job.id), "meta.json")
	writeFileSync(path, "damaged")
	expect(store.getMetadata(job.id)?.status).toBe("queued")
	expect(readdirSync(store.files.directory(job.id)).some((name) => name.endsWith(".damaged"))).toBe(true)
	expect(lstatSync(path).mode & 0o777).toBe(0o600)
	expect(lstatSync(store.files.directory(job.id)).mode & 0o777).toBe(0o700)
	const altered = JSON.parse(readFileSync(path, "utf8")) as { status: string }
	altered.status = "running"
	writeFileSync(path + ".bak", JSON.stringify(altered))
	expect(() => store.getMetadata(job.id)).toThrow("Conflicting")
})
it("rejects path traversal and symlinked payloads without exposing outside content", () => {
	const store = testJobStore(),
		job = store.create(input()),
		directory = store.files.directory(job.id)
	expect(() => store.files.directory("../secret")).toThrow("Invalid")
	expect(() => store.readCheckpoint(job.id, "../../secret.json")).toThrow("Invalid")
	const file = join(directory, "comic.json")
	symlinkSync(join(directory, "args.json"), file)
	expect(() => store.readCheckpoint(job.id, "comic.json")).toThrow("unavailable")
})

it("retries a failed intent save with the returned result, while unrelated jobs continue", async () => {
	vi.useFakeTimers()
	try {
		const store = testJobStore(),
			job = store.create(input("save-result")),
			other = store.create(input("unrelated"))
		let unavailable = false
		const original = atomic.writeAtomicFile
		const spy = vi.spyOn(atomic, "writeAtomicFile").mockImplementation((path, ...args) => {
			if (unavailable && path.includes(job.id) && path.includes("operation.json"))
				throw new Error("temporary full disk")
			return original(path, ...args)
		})
		const execute = vi.fn((item: { id: string }) => {
			if (item.id === job.id) unavailable = true
			return Promise.resolve({ ok: true, text: "generated once" })
		})
		const executor = new ToolJobExecutor(store, { execute })
		await executor.tick()
		await vi.advanceTimersByTimeAsync(1)
		expect(store.getMetadata(other.id)?.status).toBe("succeeded")
		expect(store.getMetadata(job.id)?.status).toBe("running")
		unavailable = false
		await vi.advanceTimersByTimeAsync(3000)
		expect(store.getResult(job.id)?.text).toBe("generated once")
		expect(store.getMetadata(job.id)?.status).toBe("succeeded")
		expect(execute.mock.calls.filter(([item]) => item.id === job.id)).toHaveLength(1)
		spy.mockRestore()
		await executor.shutdown()
	} finally {
		vi.useRealTimers()
	}
})
