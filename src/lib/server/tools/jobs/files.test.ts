import { afterEach, expect, it, vi } from "vitest"
import { existsSync, readFileSync, writeFileSync, readdirSync, chmodSync, rmSync } from "node:fs"
import { join } from "node:path"
import { restartTestCoreOwner } from "../../../../server/test-core-owner"
import { ToolJobStore } from "./store"
import { testJobStore } from "./test-support"
import { closeJobFiles, jobResourceStateAvailable } from "./files"
import { markdownBlocks, parseAction, serializeAction } from "../../chat/markdown"
import { updateDocument } from "../../chat/document"
import { conversationQuery } from "../../chat/conversation-engine"
import { JobStorageError } from "./records"
const input = (callId = "call", resources: string[] = []) => ({
	name: "generate_image",
	args: { prompt: "same identity" },
	callId,
	owner: { userId: "user-1", sessionId: "chat", runId: "run", workspace: "/tmp" },
	resources,
	dependencies: [],
})
async function restartWorker(ready: () => void): Promise<void> {
	await restartTestCoreOwner()
	await vi.waitFor(ready, { timeout: 5000 })
}
function editStandalonePayload(store: ToolJobStore, id: string, path: string, value: unknown): void {
	const file = join(store.root, id + ".md")
	const block = markdownBlocks(readFileSync(file, "utf8"))[0]
	const action = parseAction(block.metadata, block.body)
	if (value === undefined) delete action.payloads[path]
	else (action.payloads as Record<string, unknown>)[path] = value
	writeFileSync(file, serializeAction(id, action))
}
afterEach(() => {
	vi.restoreAllMocks()
	vi.useRealTimers()
	closeJobFiles()
})
it("commits a terminal outcome and its failure event together in the owning Markdown file", () => {
	const store = testJobStore(),
		job = store.create(input())
	chmodSync(store.files.chats, 0o500)
	try {
		expect(() => store.finish(job.id, "failed", { ok: false, text: "Exact failure" })).toThrow()
		expect(store.getMetadata(job.id)?.status).toBe("queued")
	} finally {
		chmodSync(store.files.chats, 0o700)
	}
	store.finish(job.id, "failed", { ok: false, text: "Exact failure" })
	closeJobFiles(store.root)
	const reopened = new ToolJobStore(store.root)
	expect(reopened.getResult(job.id)?.text).toBe("Exact failure")
	expect(reopened.failures()).toHaveLength(1)
	expect(readdirSync(store.files.chats).some((name) => name.includes(".tmp"))).toBe(false)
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
it("rejects traversal paths and stores no duplicate payload directories", () => {
	const store = testJobStore(),
		job = store.create(input())
	expect(() => store.readCheckpoint(job.id, "../../secret.json")).toThrow("Invalid")
	expect(store.get("../secret")).toBeNull()
	expect(existsSync(join(store.root, "items"))).toBe(false)
	expect(existsSync(join(store.root, "state.json"))).toBe(false)
})
it("restores every known profile's inventory safety after the native worker restarts", async () => {
	const damaged = testJobStore()
	const reserved = damaged.create(input("reserved", ["gpu"]))
	const path = join(damaged.files.chats, "chat.md")
	const original = readFileSync(path, "utf8")
	writeFileSync(path, "damaged")
	expect(() => damaged.getMetadata(reserved.id)).toThrow()
	const healthy = testJobStore()
	const queued = healthy.create(input("healthy", ["gpu"]))
	expect(jobResourceStateAvailable()).toBe(false)
	await restartWorker(() => expect(healthy.getMetadata(queued.id)?.status).toBe("queued"))
	// Only the healthy profile has been read since restart. The other profile's
	// damaged inventory must still prevent shared-resource dispatch.
	expect(jobResourceStateAvailable()).toBe(false)
	writeFileSync(path, original)
	expect(damaged.getMetadata(reserved.id)?.status).toBe("queued")
	expect(healthy.getMetadata(queued.id)?.status).toBe("queued")
	expect(jobResourceStateAvailable()).toBe(true)
})

it("retains an unavailable child receipt instead of accepting the same external action again", () => {
	const store = testJobStore()
	const parent = store.create({ ...input("parent"), owner: { userId: "user-1", runId: "run", workspace: "/tmp" } })
	store.claim(parent.id)
	const childInput = {
		...input("child"),
		owner: { userId: "user-1", runId: parent.id, workspace: "/tmp", parentJobId: parent.id },
	}
	const child = store.create(childInput)
	store.finish(child.id, "succeeded", { ok: true, text: "External action completed" })
	store.markDelivered(child.id)
	const receipts = store.readCheckpoint(parent.id, "call-results.json")
	store.saveCheckpoint(parent.id, { "call-results.json": { damaged: true } })
	expect(() => store.create(childInput)).toThrow(/receipts unavailable/)
	store.saveCheckpoint(parent.id, { "call-results.json": receipts })
	expect(store.create(childInput).id).toBe(child.id)
	expect(store.listMetadata()).toHaveLength(1)
})

it.each(["damaged", null, false, undefined, { revision: 1, value: [] }])(
	"keeps damaged or missing child receipts recoverable: %j",
	(damaged) => {
		const store = testJobStore()
		const parent = store.create({ ...input("parent"), owner: { userId: "user-1", runId: "run", workspace: "/tmp" } })
		store.claim(parent.id)
		const childInput = { ...input("child"), owner: { ...parent.owner, runId: parent.id, parentJobId: parent.id } }
		const child = store.create(childInput)
		store.finish(child.id, "succeeded", { ok: true, text: "Sent once" })
		store.markDelivered(child.id)
		const path = join(store.root, parent.id + ".md")
		const original = readFileSync(path, "utf8")
		editStandalonePayload(store, parent.id, "call-results.json", damaged)
		expect(() => store.create(childInput)).toThrow(JobStorageError)
		// Independent work can still be accepted and run while this parent waits for repair.
		const healthy = store.create({ ...input("healthy"), owner: parent.owner })
		store.finish(healthy.id, "succeeded", { ok: true, text: "Other work finished" })
		writeFileSync(path, original)
		expect(store.create(childInput).id).toBe(child.id)
	},
)

it("reads clearly encoded checkpoint objects and numeric revisions without rejecting them", () => {
	const store = testJobStore()
	const parent = store.create({ ...input("parent"), owner: { userId: "user-1", runId: "run", workspace: "/tmp" } })
	const payload = { revision: "3", value: { index: 0, status: "running", childId: "existing-child" } }
	editStandalonePayload(store, parent.id, "iterations/0/meta.json", JSON.stringify(payload))
	expect(store.files.read(parent.id, "iterations/0/meta.json")).toEqual({ ...payload, revision: 3 })
})

it.each(["conversation", "standalone"] as const)(
	"keeps missing accepted %s work protected through a native restart",
	async (kind) => {
		const damaged = testJobStore()
		const request =
			kind === "conversation"
				? input("ongoing")
				: { ...input("ongoing"), owner: { userId: "user-1", runId: "run", workspace: "/tmp" } }
		const job = damaged.create(request)
		damaged.claim(job.id)
		damaged.pending(job.id, [{ kind: "sentinel_run", id: "already-running" }], {
			ok: true,
			text: "Accepted remotely",
		})
		const path = kind === "conversation" ? join(damaged.files.chats, "chat.md") : join(damaged.root, job.id + ".md")
		const original = readFileSync(path, "utf8")
		if (kind === "conversation")
			updateDocument(damaged.files.chats, "chat", (chat) => {
				delete chat.actions?.[job.id]
			})
		else rmSync(path)
		const healthy = testJobStore()
		const shared = healthy.create(input("gpu", ["gpu"]))
		await restartWorker(() => expect(healthy.getMetadata(shared.id)?.status).toBe("queued"))
		// Test availability before reading the lost job: the guard must be restored proactively.
		expect(jobResourceStateAvailable()).toBe(false)
		expect(() => damaged.getMetadata(job.id)).toThrow(JobStorageError)
		expect(() => damaged.create(request)).toThrow(JobStorageError)
		writeFileSync(path, original)
		expect(damaged.get(job.id)).toMatchObject({
			id: job.id,
			status: "pending",
			external: [{ kind: "sentinel_run", id: "already-running" }],
		})
		expect(damaged.create(request).id).toBe(job.id)
		expect(healthy.getMetadata(shared.id)?.status).toBe("queued")
		expect(jobResourceStateAvailable()).toBe(true)
	},
)

it.each([false, true])("reconciles child guards after a lost reply and parent repair=%s", async (repairParent) => {
	const store = testJobStore()
	const parent = store.create({ ...input("parent"), owner: { userId: "user-1", runId: "run", workspace: "/tmp" } })
	store.claim(parent.id)
	const child = store.create({
		...input("child"),
		owner: { ...parent.owner, runId: parent.id, parentJobId: parent.id },
	})
	// Publish the outcome without delivering its guard updates to the JS host.
	conversationQuery({
		op: "job",
		root: store.root,
		method: "finish",
		args: [child.id, "succeeded", { ok: true, text: "Sent once" }],
		now: Date.now(),
	})
	store.markDelivered(child.id)
	const path = join(store.root, parent.id + ".md")
	const original = readFileSync(path, "utf8")
	if (repairParent) writeFileSync(path, "temporarily unavailable")
	const healthy = testJobStore()
	await restartWorker(() => expect(() => healthy.files.ensure()).not.toThrow())
	if (repairParent) {
		expect(jobResourceStateAvailable()).toBe(false)
		writeFileSync(path, original)
	}
	expect(store.get(child.id)?.result?.text).toBe("Sent once")
	expect(jobResourceStateAvailable()).toBe(true)
})

it("forgets handed-off standalone guards before the worker restarts", async () => {
	const store = testJobStore()
	const job = store.create({ ...input("done"), owner: { userId: "user-1", runId: "run", workspace: "/tmp" } })
	store.finish(job.id, "succeeded", { ok: true, text: "Done" })
	store.markDelivered(job.id)
	await restartWorker(() => expect(store.getMetadata(job.id)).toBeNull())
	expect(jobResourceStateAvailable()).toBe(true)
})

it("retries a failed startup scan without confusing accepted work with duplicate records", async () => {
	const store = testJobStore()
	const job = store.create(input("chat-job"))
	store.create({ ...input("standalone"), owner: { userId: "user-1", runId: "run", workspace: "/tmp" } })
	const blocker = join(store.root, "needs-repair.txt")
	writeFileSync(blocker, "temporarily unavailable inventory")
	const healthy = testJobStore()
	await restartWorker(() => expect(() => healthy.files.ensure()).not.toThrow())
	expect(() => store.files.ensure()).toThrow(JobStorageError)
	expect(() => store.files.ensure()).toThrow(JobStorageError)
	expect(jobResourceStateAvailable()).toBe(false)
	rmSync(blocker)
	store.files.ensure()
	expect(store.create(input("chat-job")).id).toBe(job.id)
	expect(store.listMetadata()).toHaveLength(2)
	expect(store.create(input("after-repair")).status).toBe("queued")
	expect(jobResourceStateAvailable()).toBe(true)
})
