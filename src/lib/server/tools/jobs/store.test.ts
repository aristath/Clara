import Database from "better-sqlite3"
import { afterEach, expect, it, vi } from "vitest"
import { ToolJobStore, terminalJobStatuses, type JobStatus } from "./store"

const databases: Database.Database[] = []
function setup() {
	const db = new Database(":memory:")
	databases.push(db)
	return { db, store: new ToolJobStore(db) }
}
function create(store: ToolJobStore, callId: string) {
	return store.create({
		name: "action",
		args: { prompt: callId },
		mode: "async",
		callId,
		owner: { userId: "user-1", sessionId: "chat", runId: "run", workspace: "/tmp" },
		resources: [],
		dependencies: [],
	})
}
afterEach(() => {
	vi.restoreAllMocks()
	for (const db of databases.splice(0)) db.close()
})

it("returns only terminal undelivered jobs, in insertion order, preserving stored results", () => {
	const { db, store } = setup()
	const expected: string[] = []
	for (const status of ["queued", "running", "pending", ...terminalJobStatuses] as JobStatus[]) {
		for (const delivered of [false, true]) {
			const job = create(store, status + delivered)
			db.prepare("UPDATE tool_jobs SET status=?, result=?, delivered_at=? WHERE id=?").run(
				status,
				JSON.stringify({ ok: true, text: "Saved output" }),
				delivered ? 0 : null,
				job.id,
			)
			if (!delivered && terminalJobStatuses.includes(status)) expected.push(job.id)
		}
	}
	const pending = store.undelivered()
	expect(pending.map((job) => job.id)).toEqual(expected)
	for (const job of pending) {
		expect(job).not.toHaveProperty("result")
		expect(job).not.toHaveProperty("args")
		store.markDelivered(job.id)
		expect(store.get(job.id)?.result).toEqual({ ok: true, text: "Saved output" })
	}
	expect(store.undelivered()).toEqual([])
})

it("adds the delivery index to existing ledgers and avoids sorting completed history", () => {
	const { db, store } = setup()
	const result = { ok: true, text: "Historical output ".repeat(2000) }
	for (let i = 0; i < 40; i++) {
		const job = create(store, `history-${i}`)
		db.prepare("UPDATE tool_jobs SET status='succeeded', result=?, delivered_at=1 WHERE id=?").run(
			JSON.stringify(result),
			job.id,
		)
	}
	db.exec("DROP INDEX tool_jobs_undelivered")
	const migrated = new ToolJobStore(db)
	const prepare = vi.spyOn(db, "prepare")
	expect(migrated.undelivered()).toEqual([])
	const query = prepare.mock.calls.find(
		([sql]) => sql.includes("delivered_at IS NULL") && sql.startsWith("SELECT"),
	)![0]
	prepare.mockRestore()
	const plan = db.prepare("EXPLAIN QUERY PLAN " + query).all(...terminalJobStatuses) as { detail: string }[]
	expect(plan.some((row) => row.detail.includes("tool_jobs_undelivered"))).toBe(true)
	expect(plan.some((row) => row.detail.includes("TEMP B-TREE"))).toBe(false)
	expect(store.list()).toHaveLength(40)
	expect(store.list()[0].result).toEqual(result)
})

it("reads scheduling metadata without decoding argument and result bodies", () => {
	const { db, store } = setup()
	const job = create(store, "metadata")
	db.prepare("UPDATE tool_jobs SET args='not JSON', result='not JSON' WHERE id=?").run(job.id)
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
