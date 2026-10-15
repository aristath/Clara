import Database from "better-sqlite3"
import { afterEach, expect, it, vi } from "vitest"
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, existsSync, readdirSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { createHash } from "node:crypto"
import { migrateToolJobs } from "./migrate"
import { ToolJobStore } from "./store"
import { closeJobFiles, jobRelativePath } from "./files"
import { WorkflowStore } from "../workflows/store"
import { ComicStore } from "../comic-strips/store"
import * as atomic from "../../files/atomic"
const roots: string[] = []
afterEach(() => {
	vi.restoreAllMocks()
	for (const root of roots.splice(0)) {
		closeJobFiles()
		rmSync(root, { recursive: true, force: true })
	}
})
function fixture() {
	const root = mkdtempSync(join(tmpdir(), "clara-job-migration-test-"))
	roots.push(root)
	const user = join(root, "users", "user-1")
	mkdirSync(user, { recursive: true })
	mkdirSync(join(root, "shared"))
	writeFileSync(join(root, "shared", "users.json"), JSON.stringify({ users: [{ id: "user-1" }, { id: "empty" }] }))
	const db = new Database(join(user, ".state.sqlite"))
	db.pragma("journal_mode=WAL")
	db.exec(`CREATE TABLE tool_jobs(id TEXT PRIMARY KEY,call_key TEXT,call_id TEXT,name TEXT,args TEXT,mode TEXT,owner TEXT,resources TEXT,dependencies TEXT,status TEXT,result TEXT,external TEXT,created_at INTEGER,updated_at INTEGER,delivered_at INTEGER,cancel_requested INTEGER);
 CREATE TABLE tool_job_failures(id INTEGER PRIMARY KEY AUTOINCREMENT,job_id TEXT,session_id TEXT,status TEXT,run_id TEXT,created_at INTEGER,kind TEXT,attempts INTEGER,next_attempt_at INTEGER);
 CREATE TABLE workflow_iterations(job_id TEXT,iteration INTEGER,status TEXT,child_id TEXT,session_id TEXT,queue_id INTEGER,result TEXT,updated_at INTEGER);
 CREATE TABLE comic_strips(id TEXT,record TEXT,created_at INTEGER,updated_at INTEGER);`)
	const owner = { userId: "user-1", sessionId: "chat", runId: "run", workspace: "/tmp" }
	db.prepare("INSERT INTO tool_jobs VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)").run(
		"job-one",
		"run:call",
		"call",
		"foreach",
		JSON.stringify({ items: [1], body: { tool: "read_file" } }),
		"async",
		JSON.stringify(owner),
		'["gpu"]',
		"[]",
		"pending",
		JSON.stringify({
			ok: true,
			text: "Saved output",
			data: { large: "x".repeat(100_000) },
			artifacts: [{ type: "file", path: "story.json" }],
		}),
		'[{"kind":"workflow","id":"job-one"}]',
		1,
		2,
		null,
		1,
	)
	db.prepare("INSERT INTO tool_job_failures VALUES(?,?,?,?,?,?,?,?,?)").run(
		19,
		"job-one",
		"chat",
		"running",
		"continuation",
		3,
		"resume",
		4,
		9000,
	)
	db.prepare("INSERT INTO workflow_iterations VALUES(?,?,?,?,?,?,?,?)").run(
		"job-one",
		0,
		"succeeded",
		"child",
		"worker",
		12,
		JSON.stringify({ ok: true, text: "Iteration", data: { huge: "x".repeat(100_000) } }),
		4,
	)
	const comic = {
		id: "job-one",
		asset_id: "story-asset",
		status: "generating",
		plan: { scenes: [] },
		tasks: [],
		scenes: [],
		completed_tasks: ["one"],
		phase: "reviewing",
		current_scene: "two",
	}
	db.prepare("INSERT INTO comic_strips VALUES(?,?,?,?)").run("job-one", JSON.stringify(comic), 1, 4)
	const hashes = () =>
		Object.fromEntries(
			[".state.sqlite", ".state.sqlite-wal", ".state.sqlite-shm"]
				.filter((name) => existsSync(join(user, name)))
				.map((name) => [
					name,
					createHash("sha256")
						.update(readFileSync(join(user, name)))
						.digest("hex"),
				]),
		)
	return { root, user, db, comic, hashes }
}
it("migrates WAL data, inactive profiles, checkpoint bodies, receipts and high-water marks without touching sources", () => {
	const { root, user, db, hashes, comic } = fixture()
	const before = hashes()
	expect(migrateToolJobs(root, { dryRun: true }).users).toHaveLength(2)
	expect(existsSync(join(user, "tool-jobs"))).toBe(false)
	expect(hashes()).toEqual(before)
	const report = migrateToolJobs(root)
	expect(report.users.find((entry) => entry.userId === "user-1")).toMatchObject({
		jobs: 1,
		failureEvents: 1,
		workflowIterations: 1,
		comicStrips: 1,
		nextEventId: 20,
	})
	expect(migrateToolJobs(root, { verify: true }).mode).toBe("verify")
	expect(hashes()).toEqual(before)
	const store = new ToolJobStore(join(user, "tool-jobs"))
	expect(store.get("job-one")).toMatchObject({
		status: "pending",
		cancelRequested: true,
		result: { text: "Saved output" },
	})
	expect(store.files.get("job-one")?.event).toMatchObject({
		id: 19,
		status: "running",
		runId: "continuation",
		attempts: 4,
		nextAttemptAt: 9000,
	})
	expect(new WorkflowStore(store).getResult("job-one", 0)?.data?.huge).toHaveLength(100_000)
	expect(new ComicStore(store).get("job-one")).toEqual(comic)
	store.markDelivered("job-one")
	expect(migrateToolJobs(root).users.find((entry) => entry.userId === "user-1")?.alreadyMigrated).toBe(true)
	expect(store.getMetadata("job-one")?.deliveredAt).not.toBeNull()
	expect(hashes()).toEqual(before)
	db.close()
})
it("preflights all users before writing and preserves conflicting destination records", () => {
	const { root, user, db } = fixture()
	const bad = join(root, "users", "empty", "tool-jobs")
	mkdirSync(bad, { recursive: true })
	writeFileSync(join(bad, "unexpected.json"), "{}")
	expect(() => migrateToolJobs(root)).toThrow("Conflicting")
	expect(existsSync(join(user, "tool-jobs"))).toBe(false)
	expect(readFileSync(join(bad, "unexpected.json"), "utf8")).toBe("{}")
	db.close()
})
it("resumes interrupted publication without resetting or duplicating records", () => {
	const { root, user, db } = fixture()
	const write = atomic.writeAtomicFile
	const spy = vi.spyOn(atomic, "writeAtomicFile").mockImplementation((path, ...args) => {
		if (path.includes("args.json")) throw new Error("temporary disk failure")
		return write(path, ...args)
	})
	expect(() => migrateToolJobs(root)).toThrow()
	expect(existsSync(join(user, "tool-jobs", "initialized"))).toBe(false)
	spy.mockRestore()
	migrateToolJobs(root)
	migrateToolJobs(root, { verify: true })
	expect(readdirSync(join(user, "tool-jobs", jobRelativePath("job-one")))).toContain("args.json")
	db.close()
})
it("requires explicit migration for an existing database and never initializes it as an empty ledger", () => {
	const { root, user, db } = fixture()
	const store = new ToolJobStore(join(user, "tool-jobs"), [join(user, ".state.sqlite")])
	expect(() => store.listMetadata()).toThrow("migration")
	migrateToolJobs(root)
	expect(store.listMetadata()).toHaveLength(1)
	db.close()
})
