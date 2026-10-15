import { patchJob } from "../tools/jobs/test-support"
import { getToolJobStore } from "../tools/jobs/runtime-store"
import { resetTestChatFiles } from "./file-test-support"
import { chatStore } from ".//file-store"
import { fixtureSession, fixtureMessage } from ".//file-test-support"
import { afterEach, beforeEach, expect, it } from "vitest"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createUserStateDb } from "../core/user-db"
import { GoalStore } from "./goals"
import { ToolJobStore, type JobStatus } from "../tools/jobs/store"
import { markSessionPrivate } from "./privacy"

let handle: ReturnType<typeof createUserStateDb>
let store: GoalStore
let jobs: ToolJobStore
beforeEach(() => {
	resetTestChatFiles(chatStore())
	handle = createUserStateDb(":memory:")
	for (const id of ["a", "b"]) fixtureSession(chatStore(), id, id, 1, 1, null)
	store = new GoalStore(getToolJobStore())
	jobs = getToolJobStore()
})
afterEach(() => handle.db.close())
function goalJob(goalId: string, sessionId = "a") {
	return jobs.create({
		name: "generate_image",
		args: {},
		callId: crypto.randomUUID(),
		mode: "async",
		owner: { userId: "test", sessionId, goalId, runId: "run", workspace: "/tmp" },
		resources: [],
		dependencies: [],
	})
}

it("preserves other metadata and uses no new goal table", () => {
	chatStore().update("a", (chat) => {
		chat.metadata.meta = { custom: 42, internal: { kind: "worker" } }
	})
	const before = handle.db.prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").all()
	const goal = store.create("a", "Make a story", "Three finished panels", "create-1")
	expect(store.create("a", goal.objective, goal.done_when, "create-2").id).toBe(goal.id)
	expect(() => store.create("a", "Different", "Different")).toThrow(/open goal/)
	store.update("a", goal.id, { progress: "Made one panel" })
	store.complete("a", goal.id, "Three verified panels: story.json")
	expect(store.complete("a", goal.id, "retry").result).toContain("story.json")
	expect(store.create("a", goal.objective, goal.done_when, "create-1").status).toBe("completed")
	expect(chatStore().read("a")!.metadata.meta).toMatchObject({
		custom: 42,
		internal: { kind: "worker" },
		goal: { status: "completed" },
	})
	expect(handle.db.prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").all()).toEqual(before)
	expect(() => store.update("a", goal.id, { status: "active" })).toThrow(/cannot be changed/)
	expect(store.create("a", "Next", "Done").id).not.toBe(goal.id)
})

it("checks conversation ownership, archive and privacy before mutating", () => {
	const goal = store.create("a", "Task", "Done")
	expect(() => store.update("b", goal.id, { progress: "Wrong conversation" })).toThrow(/current goal/)
	expect(() => store.create("missing", "Task", "Done")).toThrow(/unavailable/)
	markSessionPrivate("a", "test-password", chatStore())
	expect(() => store.complete("a", goal.id, "Done")).toThrow(/locked/)
	chatStore().update("b", (chat) => {
		chat.metadata.archived_at = 1
	})
	expect(() => store.create("b", "Task", "Done")).toThrow(/unavailable/)
})

it.each(["queued", "running", "pending", "failed", "cancelled", "unknown"] as JobStatus[])(
	"rejects completion with %s jobs until inspected/resolved",
	(status) => {
		const goal = store.create("a", "Task", "Done")
		const job = goalJob(goal.id)
		patchJob(jobs, job.id, { status })
		expect(() => store.complete("a", goal.id, "Done")).toThrow(/unfinished or unresolved/)
		if (["failed", "cancelled", "unknown"].includes(status)) {
			expect(() => store.update("a", goal.id, { resolved_job_ids: [job.id] })).toThrow(/Describe/)
			store.update("a", goal.id, {
				resolved_job_ids: [job.id],
				progress: "Inspected the saved output and verified the replacement",
			})
			expect(store.complete("a", goal.id, "Done").status).toBe("completed")
		} else
			expect(() => store.update("a", goal.id, { resolved_job_ids: [job.id], progress: "No" })).toThrow(
				/Only inspected/,
			)
	},
)

it("waits on owned metadata, including a job that finished before the wait was saved", () => {
	const goal = store.create("a", "Task", "Done")
	const job = goalJob(goal.id)
	const foreign = goalJob(goal.id, "b")
	expect(store.pending("a").map((job) => job.id)).toEqual([job.id])
	expect(() => store.update("a", goal.id, { status: "waiting", job_ids: [foreign.id] })).toThrow(/belonging/)
	jobs.finish(job.id, "succeeded", { ok: true, text: "Ready" })
	store.update("a", goal.id, { status: "waiting", job_ids: [job.id] })
	expect(store.update("a", goal.id, { progress: "Still awaiting continuation" }).waiting_job_ids).toEqual([job.id])
	expect(store.complete("a", goal.id, "Verified").status).toBe("completed")
})

it("waits for a newer real user message, while paused and cancelled goals stay stopped", () => {
	const first = Number(fixtureMessage(chatStore(), "a", "user", "hello", 1))
	const goal = store.create("a", "Task", "Done")
	expect(goal.source_message_id).toBe(first)
	store.update("a", goal.id, { status: "waiting", wait_for: "user" })
	store.activateForUserReply("a", first)
	expect(store.get("a")?.status).toBe("waiting")
	const second = Number(fixtureMessage(chatStore(), "a", "user", "answer", 2))
	store.activateForUserReply("a", second)
	expect(store.get("a")?.status).toBe("active")
	store.update("a", goal.id, { status: "paused" })
	store.activateForUserReply("a", second + 1)
	expect(store.get("a")?.status).toBe("paused")
	expect(() => store.complete("a", goal.id, "Done")).toThrow(/Resume/)
	store.update("a", goal.id, { status: "cancelled" })
	expect(() => store.update("a", goal.id, { status: "active" })).toThrow(/cannot be changed/)
})

it("survives a real database close/reopen with linkage and other metadata intact", () => {
	const dir = mkdtempSync(join(tmpdir(), "clara-goal-"))
	const path = join(dir, "sessions.db")
	let disk = createUserStateDb(path)
	try {
		fixtureSession(chatStore(), "saved", "saved", 1, 1, null)
		const saved = new GoalStore(getToolJobStore()).create("saved", "Persistent", "Verified")
		new GoalStore(getToolJobStore()).update("saved", saved.id, {
			status: "waiting",
			wait_for: "user",
			progress: "Need an answer",
		})
		disk.db.close()
		disk = createUserStateDb(path)
		expect(new GoalStore(getToolJobStore()).get("saved")).toMatchObject({
			id: saved.id,
			status: "waiting",
			progress: "Need an answer",
			revision: 2,
		})
	} finally {
		disk.db.close()
		rmSync(dir, { recursive: true, force: true })
	}
})
