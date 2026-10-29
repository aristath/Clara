import { expect, it, vi } from "vitest"
import { readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { testJobStore, corruptJobPayloads, patchJob } from "./test-support"
import { terminalJobStatuses, type ToolJobStore, type JobStatus } from "./store"
import { closeJobFiles } from "./files"
import { ToolJobStore as Store } from "./store"
function create(store: ToolJobStore, callId: string) {
	return store.create({
		name: "action",
		args: { prompt: callId },
		callId,
		owner: { userId: "user-1", sessionId: "chat", runId: "run", workspace: "/tmp" },
		resources: [],
		dependencies: [],
	})
}
it("returns only terminal undelivered jobs, in insertion order, preserving stored results", () => {
	const store = testJobStore(),
		expected: string[] = []
	for (const status of ["queued", "running", "pending", ...terminalJobStatuses] as JobStatus[])
		for (const delivered of [false, true]) {
			const job = create(store, status + delivered)
			if (status === "running") store.claim(job.id)
			else if (status === "pending") {
				store.claim(job.id)
				store.pending(job.id, [], { ok: true, text: "Saved output" })
			} else if (terminalJobStatuses.includes(status))
				store.finish(job.id, status as "succeeded", { ok: true, text: "Saved output" })
			if (delivered) store.markDelivered(job.id)
			if (!delivered && terminalJobStatuses.includes(status)) expected.push(job.id)
		}
	expect(store.undelivered().map((job) => job.id)).toEqual(expected)
	for (const job of store.undelivered()) {
		expect(job).not.toHaveProperty("result")
		expect(job).not.toHaveProperty("args")
		store.markDelivered(job.id)
		expect(store.files.get(job.id)?.archived).toBe(true)
	}
	expect(store.undelivered()).toEqual([])
})
it("rebuilds metadata once and polls only the active inventory without payload reads", () => {
	const store = testJobStore()
	for (let i = 0; i < 80; i++) {
		const job = create(store, `history-${i}`)
		store.finish(job.id, "succeeded", { ok: true, text: "Historical output ".repeat(2000) })
		patchJob(store, job.id, { deliveredAt: Date.now() })
		corruptJobPayloads(store, job.id)
	}
	const queued = create(store, "active")
	closeJobFiles(store.root)
	const reopened = new Store(store.root)
	const get = vi.spyOn(reopened, "getResult")
	reopened.pruneFinished()
	expect(reopened.undelivered()).toEqual([])
	expect(reopened.listMetadata(["queued"]).map((job) => job.id)).toEqual([queued.id])
	expect(get).not.toHaveBeenCalled()
	expect(reopened.listMetadata()).toHaveLength(1)
}, 30_000) // Includes durable setup for 80 historical jobs under full-suite load.
it("reads scheduling metadata without reading argument or result bodies", () => {
	const store = testJobStore(),
		job = create(store, "metadata")
	corruptJobPayloads(store, job.id)
	expect(store.getMetadata(job.id)).toMatchObject({
		id: job.id,
		status: "queued",
		owner: { runId: "run" },
		resources: [],
	})
	expect(store.getMetadata(job.id)).not.toHaveProperty("args")
	expect(store.listMetadata(["queued"])).toHaveLength(1)
	expect(store.listMetadata(["pending"])).toEqual([])
	expect(store.listMetadata([])).toEqual([])
	expect(store.getMetadata("missing")).toBeNull()
	expect(() => store.get(job.id)).toThrow()
})
it("keeps call identity, claims, failure retries and independent result delivery across reopening", () => {
	const store = testJobStore(),
		job = create(store, "call")
	expect(create(store, "call").id).toBe(job.id)
	expect(store.claim(job.id)).toBe(true)
	expect(store.claim(job.id)).toBe(false)
	store.finish(job.id, "failed", { ok: false, text: "Original failure" })
	const events = store.claimFailures("chat", "continuation")
	expect(events).toHaveLength(1)
	closeJobFiles(store.root)
	const reopened = new Store(store.root)
	expect(reopened.failures()).toEqual([])
	reopened.recoverFailures()
	expect(reopened.failures()).toHaveLength(1)
	reopened.claimFailures("chat", "retry")
	reopened.releaseFailures("retry")
	expect(reopened.failures()).toEqual([])
	expect(reopened.files.get(job.id)?.event).toMatchObject({ status: "queued", attempts: 1 })
	expect(reopened.undelivered()).toHaveLength(1)
	reopened.markDelivered(job.id)
	expect(reopened.getResult(job.id)?.text).toBe("Original failure")
	expect(reopened.hasUnfinishedEvents("chat")).toBe(true)
})
it("reports damaged canonical metadata without inventing repaired copies", () => {
	const store = testJobStore(),
		job = create(store, "damage")
	const path = join(store.files.chats, "chat.md")
	const damaged = readFileSync(path, "utf8").replace('"status":"queued"', '"status":"invalid"')
	writeFileSync(path, damaged)
	expect(() => store.getMetadata(job.id)).toThrow()
	expect(readFileSync(path, "utf8")).toBe(damaged)
})
