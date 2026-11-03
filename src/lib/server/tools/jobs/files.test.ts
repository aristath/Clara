import { afterEach, expect, it, vi } from "vitest"
import { existsSync, readFileSync, writeFileSync, readdirSync, chmodSync, rmSync } from "node:fs"
import { join } from "node:path"
import { execFileSync } from "node:child_process"
import { appRoot } from "../../core/app-root"
import { ToolJobStore } from "./store"
import { testJobStore } from "./test-support"
import { closeJobFiles, jobResourceStateAvailable } from "./files"
import { ToolJobExecutor } from "./executor"
import { FileChatStore } from "../../chat/file-store"
import { fixtureSession } from "../../chat/file-test-support"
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
	const executable = join(appRoot(), ".bin", "conversations")
	const children = execFileSync("ps", ["-o", "pid=,args=", "--ppid", String(process.pid)], { encoding: "utf8" })
	const child = children
		.split("\n")
		.map((line) => /^\s*(\d+)\s+(.*)$/.exec(line))
		.find((row) => row?.[2] === executable)
	expect(child).toBeDefined()
	process.kill(Number(child![1]), "SIGKILL")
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
it("keeps new completion listeners when an old unsubscribe is called again", () => {
	const store = testJobStore()
	const job = store.create(input("listeners"))
	const oldListener = vi.fn()
	const stopOld = store.onCompletion(job.id, oldListener)
	stopOld()
	const currentListener = vi.fn()
	const stopCurrent = store.onCompletion(job.id, currentListener)
	stopOld()
	store.finish(job.id, "succeeded", { ok: true, text: "Completed once" })
	expect(oldListener).not.toHaveBeenCalled()
	expect(currentListener).toHaveBeenCalledOnce()
	expect(currentListener).toHaveBeenCalledWith(
		expect.objectContaining({ id: job.id, status: "succeeded", result: { ok: true, text: "Completed once" } }),
	)
	stopCurrent()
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
it("does not admit or execute an action when its durable acceptance fails", async () => {
	const store = testJobStore()
	chmodSync(store.files.chats, 0o500)
	try {
		expect(() => store.create(input())).toThrow()
	} finally {
		chmodSync(store.files.chats, 0o700)
	}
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

	vi.spyOn(console, "error").mockImplementation(() => undefined)
	const execute = vi.fn(() => {
		chmodSync(store.files.chats, 0o500)
		return Promise.resolve({ ok: true, text: "generated once" })
	})
	const executor = new ToolJobExecutor(store, { execute })
	try {
		await executor.tick()
		await vi.advanceTimersByTimeAsync(1)
		expect(store.getMetadata(job.id)?.status).toBe("running")
		chmodSync(store.files.chats, 0o700)
		await vi.advanceTimersByTimeAsync(3000)
		expect(store.getResult(job.id)?.text).toBe("generated once")
		expect(execute).toHaveBeenCalledOnce()
	} finally {
		chmodSync(store.files.chats, 0o700)
		await executor.shutdown()
	}
})
it.each(["conversation", "standalone"] as const)(
	"keeps the original caller waiting through a %s storage outage",
	async (kind) => {
		vi.useFakeTimers()
		const store = testJobStore()
		const request = input("waiting")
		if (kind === "standalone") delete (request.owner as Partial<typeof request.owner>).sessionId
		const job = store.create(request)
		let finish: () => void = vi.fn()
		const execute = vi.fn(
			() =>
				new Promise<{ ok: boolean; text: string }>((resolve) => {
					finish = () => resolve({ ok: true, text: "Executed once" })
				}),
		)
		const executor = new ToolJobExecutor(store, { execute })
		const path = join(
			kind === "conversation" ? store.files.chats : store.root,
			kind === "conversation" ? "chat.md" : job.id + ".md",
		)
		try {
			await executor.tick()
			await vi.advanceTimersByTimeAsync(1)
			expect(execute).toHaveBeenCalledOnce()
			chmodSync(path, 0o000)
			const settled = vi.fn()
			const waiting = executor.wait(job.id).then(
				(job) => {
					settled("completed")
					return job
				},
				(error: unknown) => {
					settled(error)
					return null
				},
			)
			await vi.advanceTimersByTimeAsync(100)
			expect(settled).not.toHaveBeenCalled()
			chmodSync(path, 0o600)
			finish()
			expect(await waiting).toMatchObject({ status: "succeeded", result: { ok: true, text: "Executed once" } })
			expect(execute).toHaveBeenCalledOnce()
		} finally {
			chmodSync(path, 0o600)
			finish()
			await executor.shutdown()
		}
	},
)
it.each(["timeout", "abort"] as const)("honors waiting %s while job storage remains unavailable", async (mode) => {
	vi.useFakeTimers()
	const store = testJobStore()
	const job = store.create(input("waiting"))
	const execute = vi.fn(() => Promise.resolve({ ok: true, text: "Executed once" }))
	const executor = new ToolJobExecutor(store, { execute })
	const path = join(store.files.chats, "chat.md")
	const controller = new AbortController()
	try {
		chmodSync(path, 0o000)
		const waiting = executor.wait(job.id, controller.signal, mode === "timeout" ? 50 : undefined)
		const rejected = expect(waiting).rejects.toThrow(
			mode === "timeout" ? "waiting timed out" : "Caller stopped waiting",
		)
		await vi.advanceTimersByTimeAsync(25)
		if (mode === "abort") controller.abort(new Error("Caller stopped waiting"))
		await vi.advanceTimersByTimeAsync(50)
		await rejected
		chmodSync(path, 0o600)
		expect(store.getMetadata(job.id)?.status).toBe("queued")
		expect(execute).not.toHaveBeenCalled()
		expect((await executor.wait(job.id)).status).toBe("succeeded")
		expect(execute).toHaveBeenCalledOnce()
	} finally {
		chmodSync(path, 0o600)
		controller.abort()
		await executor.shutdown()
	}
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
	const execute = vi.fn(() => Promise.resolve({ ok: true, text: "finished once" }))
	const executor = new ToolJobExecutor(healthy, { execute })
	try {
		await executor.tick()
		expect(execute).not.toHaveBeenCalled()
		writeFileSync(path, original)
		await executor.wait(queued.id)
		expect(execute).toHaveBeenCalledOnce()
		expect(jobResourceStateAvailable()).toBe(true)
	} finally {
		writeFileSync(path, original)
		await executor.shutdown()
	}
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
		const free = healthy.create(input("free"))
		await restartWorker(() => expect(healthy.getMetadata(shared.id)?.status).toBe("queued"))
		// Test availability before reading the lost job: the guard must be restored proactively.
		expect(jobResourceStateAvailable()).toBe(false)
		expect(() => damaged.getMetadata(job.id)).toThrow(JobStorageError)
		expect(() => damaged.create(request)).toThrow(JobStorageError)
		const execute = vi.fn(() => Promise.resolve({ ok: true, text: "Other work finished" }))
		const executor = new ToolJobExecutor(healthy, { execute })
		try {
			await executor.wait(free.id)
			expect(healthy.getMetadata(shared.id)?.status).toBe("queued")
			writeFileSync(path, original)
			expect(damaged.get(job.id)).toMatchObject({
				id: job.id,
				status: "pending",
				external: [{ kind: "sentinel_run", id: "already-running" }],
			})
			expect(damaged.create(request).id).toBe(job.id)
			await executor.wait(shared.id)
			expect(execute).toHaveBeenCalledTimes(2)
			expect(jobResourceStateAvailable()).toBe(true)
		} finally {
			writeFileSync(path, original)
			await executor.shutdown()
		}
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

it.each(
	(["conversation", "standalone"] as const).flatMap((kind) =>
		(["read", "write"] as const).flatMap((operation) =>
			(["permissions", "metadata", "file"] as const).map((fault) => ({ kind, operation, fault })),
		),
	),
)(
	"resumes pending $kind work after a temporary checkpoint $operation failure ($fault)",
	async ({ kind, operation, fault }) => {
		vi.useFakeTimers()
		const store = testJobStore()
		const request = { ...input("workflow"), name: "repeat" }
		if (kind === "standalone") delete (request.owner as Partial<typeof request.owner>).sessionId
		const job = store.create(request)
		store.claim(job.id)
		store.pending(job.id, [{ kind: "workflow", id: job.id }], { ok: true, text: "Already accepted" })
		const checkpoint = "iterations/0/meta.json"
		store.saveCheckpoint(job.id, { [checkpoint]: { index: 0, status: "queued" } })
		const directory = kind === "conversation" ? store.files.chats : store.root
		const file = join(directory, kind === "conversation" ? "chat.md" : job.id + ".md")
		const original = readFileSync(file, "utf8")
		let failure: unknown
		let first = true
		const execute = vi.fn(() => Promise.resolve({ ok: true, text: "Must not execute accepted work again" }))
		const poll = vi.fn(() => {
			const interrupt = first
			first = false
			if (interrupt) {
				if (fault === "permissions")
					chmodSync(operation === "read" ? file : directory, operation === "read" ? 0o000 : 0o500)
				else
					writeFileSync(
						file,
						fault === "file"
							? "Interrupted file edit"
							: original.replace('"status":"pending"', '"status":"damaged"'),
					)
			}
			try {
				if (operation === "read") store.readCheckpoint(job.id, checkpoint)
				else store.saveCheckpoint(job.id, { [checkpoint]: { index: 0, status: "running" } })
			} catch (error) {
				failure = error
				throw error
			} finally {
				if (interrupt) {
					if (fault === "permissions")
						chmodSync(operation === "read" ? file : directory, operation === "read" ? 0o600 : 0o700)
					else writeFileSync(file, original)
				}
			}
			return Promise.resolve({ ok: true, text: "Completed existing work" })
		})
		const executor = new ToolJobExecutor(store, { execute, poll, canResume: () => true })
		try {
			await executor.tick()
			await vi.advanceTimersByTimeAsync(1)
			expect(failure).toBeInstanceOf(JobStorageError)
			if (fault === "permissions") expect(failure).toMatchObject({ code: "EACCES" })
			expect(store.getMetadata(job.id)?.status).toBe("pending")
			expect(store.failures()).toEqual([])
			await vi.advanceTimersByTimeAsync(3000)
			await executor.tick()
			await vi.advanceTimersByTimeAsync(1)
			expect(store.get(job.id)).toMatchObject({
				status: "succeeded",
				result: { ok: true, text: "Completed existing work" },
			})
			expect(poll).toHaveBeenCalledTimes(2)
			expect(execute).not.toHaveBeenCalled()
		} finally {
			chmodSync(directory, 0o700)
			chmodSync(file, 0o600)
			await executor.shutdown()
		}
	},
)

it("preserves a genuine tool failure even when it uses a filesystem error code", async () => {
	const store = testJobStore()
	const job = store.create(input("tool-failure"))
	const execute = vi.fn(() =>
		Promise.reject(Object.assign(new Error("The tool target denied access"), { code: "EACCES" })),
	)
	const executor = new ToolJobExecutor(store, { execute, canResume: () => true })
	try {
		const result = await executor.wait(job.id)
		expect(result).toMatchObject({ status: "failed", result: { ok: false, text: "The tool target denied access" } })
		expect(execute).toHaveBeenCalledOnce()
	} finally {
		await executor.shutdown()
	}
})
