import { join } from "node:path"
import { expect, it, vi } from "vitest"
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { testJobStore, patchJob, readJobStoreInFreshProcess } from "./test-support"
import { closeJobFiles, jobResourceStateAvailable } from "./files"
import { ToolJobStore } from "./store"
const input = (callId: string) => ({
	name: "generate_image",
	args: { prompt: callId },
	callId,
	owner: { userId: "user-1", runId: "run", workspace: "/tmp" },
	resources: [],
	dependencies: [],
})
it("removes every completed job's files and call index after its result is handed off", () => {
	const store = testJobStore()
	for (const status of ["succeeded", "failed", "cancelled", "unknown"] as const) {
		const job = store.create(input(status))
		store.finish(job.id, status, { ok: status === "succeeded", text: "Outcome" })
		store.markDelivered(job.id)
		expect(existsSync(join(store.root, job.id + ".md"))).toBe(false)
		expect(store.listMetadata()).toEqual([])
		expect(store.files.byCall(`run:${status}`)).toBeNull()
	}
	const pending = store.create(input("pending"))
	closeJobFiles(store.root)
	expect(new ToolJobStore(store.root).listMetadata().map((x) => x.id)).toEqual([pending.id])
})
it("reconciles retired entries while preserving undelivered results and unfinished jobs", () => {
	const store = testJobStore(),
		old = store.create(input("old"))
	store.finish(old.id, "succeeded", { ok: true, text: "Saved asset" })
	const path = join(store.root, old.id + ".md")
	const saved = readFileSync(path)
	rmSync(path)
	expect(() => store.getMetadata(old.id)).toThrow("Undelivered action record is missing")
	expect(jobResourceStateAvailable()).toBe(false)
	writeFileSync(path, saved)
	expect(store.get(old.id)?.result).toEqual({ ok: true, text: "Saved asset" })
	// A delivered result may be retired by another owner; an accepted result
	// awaiting delivery above must remain available for repair.
	patchJob(store, old.id, { deliveredAt: Date.now() })
	rmSync(join(store.root, old.id + ".md"), { recursive: true })
	expect(store.getMetadata(old.id)).toBeNull()
	expect(store.create(input("new")).status).toBe("queued")
	expect(jobResourceStateAvailable()).toBe(true)
	const pending = store.create(input("damaged-active"))
	rmSync(join(store.root, pending.id + ".md"), { recursive: true })
	expect(() => store.getMetadata(pending.id)).toThrow()
	expect(jobResourceStateAvailable()).toBe(false)
})
it("keeps child outcomes only in unfinished parent progress, including across restart", () => {
	const store = testJobStore(),
		parent = store.create(input("parent"))
	const child = store.create({
		...input("child"),
		owner: { ...parent.owner, runId: parent.id, parentJobId: parent.id },
	})
	store.finish(child.id, "succeeded", { ok: true, text: "Child output", data: { value: 4 } })
	store.markDelivered(child.id)
	expect(existsSync(join(store.root, child.id + ".md"))).toBe(false)
	closeJobFiles(store.root)
	const reopened = new ToolJobStore(store.root)
	expect(reopened.listMetadata()).toHaveLength(1)
	expect(reopened.children(parent.id)[0].result?.data).toEqual({ value: 4 })
	expect(
		reopened.create({ ...input("child"), owner: { ...parent.owner, runId: parent.id, parentJobId: parent.id } }).id,
	).toBe(child.id)
	reopened.finish(parent.id, "succeeded", { ok: true, text: "All finished" })
	reopened.markDelivered(parent.id)
	expect(reopened.listMetadata()).toEqual([])
	expect(reopened.get(child.id)).toBeNull()
})
it("prunes old completed records without reading their retired payloads", () => {
	const store = testJobStore(),
		old = store.create(input("old"))
	store.finish(old.id, "succeeded", { ok: true, text: "old" })
	patchJob(store, old.id, { deliveredAt: Date.now() })
	const read = vi.spyOn(store, "getResult")
	store.pruneFinished()
	expect(read).not.toHaveBeenCalled()
	expect(store.getMetadata(old.id)).toBeNull()
})
it("removes the completed action while retaining only its unfinished chat continuation", () => {
	const store = testJobStore(),
		job = store.create({
			...input("failure"),
			owner: { ...input("failure").owner, sessionId: "chat", messageId: 3 },
		})
	store.finish(job.id, "failed", { ok: false, text: "Generation failed" })
	store.markDelivered(job.id)
	expect(store.getMetadata(job.id)).toBeNull()
	expect(existsSync(join(store.root, job.id + ".md"))).toBe(false)
	const notifications = store.failures("chat")
	expect(notifications).toHaveLength(1)
	const notification = store.get(notifications[0].jobId)!
	expect(notification.status).toBe("pending")
	expect(notification.args).toEqual({
		origin_job_id: job.id,
		tool: "generate_image",
		status: "failed",
		message: "Generation failed",
	})
	expect(notification.args).not.toHaveProperty("prompt")
	store.claimFailures("chat", "react")
	store.ackFailures([notifications[0].id], "react")
	expect(store.listMetadata()).toEqual([])
})

it("requeues an unacknowledged failure after model failure with backoff", () => {
	const store = testJobStore()
	const request = input("backoff")
	const job = store.create({ ...request, owner: { ...request.owner, sessionId: "chat" } })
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

it("preserves queued and started admission records in a fresh storage process", () => {
	const store = testJobStore()
	const queued = store.create({ ...input("queued"), args: { value: 1 } })
	const started = store.create({ ...input("started"), args: { value: 1 } })
	store.claim(started.id)
	closeJobFiles(store.root)
	expect(readJobStoreInFreshProcess(store.root).jobs).toEqual(
		expect.arrayContaining([
			expect.objectContaining({ id: queued.id, status: "queued", args: { value: 1 } }),
			expect.objectContaining({ id: started.id, status: "running", args: { value: 1 } }),
		]),
	)
})
