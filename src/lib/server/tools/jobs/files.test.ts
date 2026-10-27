import { afterEach, expect, it, vi } from "vitest"
import { existsSync, readFileSync, writeFileSync, readdirSync } from "node:fs"
import { join } from "node:path"
import { ToolJobStore } from "./store"
import { testJobStore } from "./test-support"
import { closeJobFiles, jobResourceStateAvailable } from "./files"
import { ToolJobExecutor } from "./executor"
import { parseJob } from "./records"
import * as atomic from "../../files/atomic"
import { FileChatStore } from "../../chat/file-store"
import { fixtureSession } from "../../chat/file-test-support"
const input = (callId = "call", resources: string[] = []) => ({
	name: "generate_image",
	args: { prompt: "same identity" },
	callId,
	owner: { userId: "user-1", sessionId: "chat", runId: "run", workspace: "/tmp" },
	resources,
	dependencies: [],
})
afterEach(() => {
	vi.restoreAllMocks()
	vi.useRealTimers()
	closeJobFiles()
})
it.each(["async", "wait"])("reads an older job without retaining its removed mode (%s)", (mode) => {
	const store = testJobStore()
	const job = store.create(input())
	const record = store.files.get(job.id)!
	const restored = parseJob({ ...record, mode })
	const current = parseJob(record)
	expect(restored).toEqual(current)
	const { args: _args, result: _result, ...metadata } = job
	expect(restored).toMatchObject(metadata)
	expect(restored).not.toHaveProperty("mode")
})
it("commits a terminal outcome and its failure event together in the owning Markdown file", () => {
	const store = testJobStore(),
		job = store.create(input())
	const original = atomic.writeAtomicFile
	const spy = vi.spyOn(atomic, "writeAtomicFile").mockImplementation((path, text, ...args) => {
		if (text.includes('"status":"failed"')) throw new Error("disk unavailable")
		return original(path, text, ...args)
	})
	expect(() => store.finish(job.id, "failed", { ok: false, text: "Exact failure" })).toThrow()
	expect(store.getMetadata(job.id)?.status).toBe("queued")
	spy.mockRestore()
	store.finish(job.id, "failed", { ok: false, text: "Exact failure" })
	closeJobFiles(store.root)
	const reopened = new ToolJobStore(store.root)
	expect(reopened.getResult(job.id)?.text).toBe("Exact failure")
	expect(reopened.failures()).toHaveLength(1)
	expect(readdirSync(store.files.chats).some((name) => name.includes(".bak") || name.includes(".tmp"))).toBe(false)
})
it("does not admit or execute an action when its durable acceptance fails", async () => {
	const store = testJobStore()
	const spy = vi.spyOn(atomic, "writeAtomicFile").mockImplementation(() => {
		throw new Error("disk unavailable")
	})
	expect(() => store.create(input())).toThrow()
	spy.mockRestore()
	expect(store.listMetadata()).toEqual([])
	const execute = vi.fn(() => Promise.resolve({ ok: true, text: "one image" }))
	const job = store.create(input()),
		executor = new ToolJobExecutor(store, { execute })
	expect(store.create(input()).id).toBe(job.id)
	expect((await executor.wait(job.id)).result?.text).toBe("one image")
	expect(execute).toHaveBeenCalledOnce()
	await executor.shutdown()
})
it("retries saving an already returned outcome without executing the action again", async () => {
	vi.useFakeTimers()
	const store = testJobStore(),
		job = store.create(input())
	const original = atomic.writeAtomicFile
	let unavailable = true
	vi.spyOn(atomic, "writeAtomicFile").mockImplementation((path, text, ...args) => {
		if (unavailable && text.includes('"status":"succeeded"')) throw new Error("full disk")
		return original(path, text, ...args)
	})
	vi.spyOn(console, "error").mockImplementation(() => undefined)
	const execute = vi.fn(() => Promise.resolve({ ok: true, text: "generated once" }))
	const executor = new ToolJobExecutor(store, { execute })
	await executor.tick()
	await vi.advanceTimersByTimeAsync(1)
	expect(store.getMetadata(job.id)?.status).toBe("running")
	unavailable = false
	await vi.advanceTimersByTimeAsync(3000)
	expect(store.getResult(job.id)?.text).toBe("generated once")
	expect(execute).toHaveBeenCalledOnce()
	await executor.shutdown()
})
it("reports missing unfinished state and withholds shared resources until it is repaired", () => {
	const store = testJobStore(),
		job = store.create(input("reserved", ["gpu"]))
	const path = join(store.files.chats, "chat.md"),
		original = readFileSync(path, "utf8")
	writeFileSync(path, "damaged")
	expect(() => store.getMetadata(job.id)).toThrow()
	expect(jobResourceStateAvailable()).toBe(false)
	writeFileSync(path, original)
	expect(store.getMetadata(job.id)?.status).toBe("queued")
	expect(jobResourceStateAvailable()).toBe(true)
})
it("recovers healthy chats independently while an unreadable owner withholds shared resources", async () => {
	const store = testJobStore()
	const free = store.create(input("free")),
		gpu = store.create(input("gpu", ["gpu"]))
	const path = join(store.files.chats, "unrelated.md")
	fixtureSession(new FileChatStore(store.files.chats, "user-1"), "unrelated")
	const valid = readFileSync(path, "utf8")
	writeFileSync(path, "damaged")
	closeJobFiles(store.root)
	const reopened = new ToolJobStore(store.root)
	const execute = vi.fn(() => Promise.resolve({ ok: true, text: "finished" }))
	const executor = new ToolJobExecutor(reopened, { execute })
	await executor.wait(free.id)
	expect(reopened.getMetadata(gpu.id)?.status).toBe("queued")
	expect(jobResourceStateAvailable()).toBe(false)
	expect(() => reopened.create({ ...input("blocked"), owner: { ...input().owner, sessionId: "unrelated" } })).toThrow(
		/unreadable/,
	)
	writeFileSync(path, valid)
	await executor.wait(gpu.id)
	expect(execute).toHaveBeenCalledTimes(2)
	expect(jobResourceStateAvailable()).toBe(true)
	await executor.shutdown()
})
it("rejects traversal paths and stores no duplicate payload directories", () => {
	const store = testJobStore(),
		job = store.create(input())
	expect(() => store.readCheckpoint(job.id, "../../secret.json")).toThrow("Invalid")
	expect(store.get("../secret")).toBeNull()
	expect(existsSync(join(store.root, "items"))).toBe(false)
	expect(existsSync(join(store.root, "state.json"))).toBe(false)
})
it("retains an uncertain interrupted outcome instead of repeating an external action", async () => {
	const store = testJobStore(),
		job = store.create(input())
	store.claim(job.id)
	closeJobFiles(store.root)
	const reopened = new ToolJobStore(store.root),
		execute = vi.fn(() => Promise.resolve({ ok: true, text: "repeat" }))
	const executor = new ToolJobExecutor(reopened, { execute })
	await executor.recover(false)
	expect(reopened.getMetadata(job.id)?.status).toBe("unknown")
	expect(execute).not.toHaveBeenCalled()
	await executor.shutdown()
})
