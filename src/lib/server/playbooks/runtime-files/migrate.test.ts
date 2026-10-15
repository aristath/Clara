import Database from "better-sqlite3"
import { afterEach, beforeEach, describe, it, expect, vi } from "vitest"
import { mkdtempSync, readFileSync, writeFileSync, rmSync, existsSync, renameSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { initializeAppSchema } from "./migration-fixture"
import { createAppStore } from "../../core/app-store"
import { closePlaybookFiles } from "./files"
import { migratePlaybookRuntime, migrationPlan } from "./migrate"
import { queuePath, runPath, stepPath } from "./records"
vi.mock("node:fs", async (original) => {
	const fs = await original<typeof import("node:fs")>()
	return { ...fs, renameSync: vi.fn(fs.renameSync) }
})
let root: string, db: InstanceType<typeof Database>
beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "clara-playbook-migrate-"))
	db = new Database(join(root, "app.sqlite"))
	initializeAppSchema(db)
	db.prepare("INSERT INTO app_settings VALUES(?,?,?)").run("device_settings", '{"defaultModel":"legacy"}', 1)
	db.prepare(
		"INSERT INTO work_queue(id,schedule_id,playbook_id,run_as_user_id,inputs_json,reasoning_effort,status,eligible_at,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?)",
	).run(
		"request/../1",
		"manual",
		"deleted-definition",
		"missing-user",
		'{"native":[true,null,4],"string":"[1]"}',
		"custom",
		"done",
		7,
		8,
		9,
	)
	db.prepare(
		"INSERT INTO playbook_runs(id,playbook_id,playbook_hash,mode,run_as_user_id,status,inputs_json,output_artifacts_json,work_item_id,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)",
	).run(
		"run/../1",
		"deleted-definition",
		"hash",
		"scheduled",
		"missing-user",
		"succeeded",
		'{"nested":{"a":true}}',
		'[{"asset_id":"same-id"}]',
		"request/../1",
		10,
		11,
	)
})
afterEach(() => {
	vi.restoreAllMocks()
	closePlaybookFiles()
	if (db.open) db.close()
	rmSync(root, { recursive: true, force: true })
})
function seed() {
	db.prepare(
		"INSERT INTO playbook_run_steps(run_id,step_id,step_type,status,resume_policy,idempotency_key,updated_at) VALUES(?,?,?,?,?,?,?)",
	).run("run/../1", "loop/0/a/..", "tool", "succeeded", "non_resumable", "key:1", 12)
	db.prepare(
		"INSERT INTO playbook_run_events(id,run_id,step_id,event_type,payload_json,created_at) VALUES(?,?,?,?,?,?)",
	).run(
		70,
		"run/../1",
		"loop/0/a/..",
		"node:complete",
		JSON.stringify({ output: '{"media_id":"same-id"}', nested: { a: [1, true] }, label: "Exact label" }),
		13,
	)
	db.prepare("UPDATE sqlite_sequence SET seq=500 WHERE name='playbook_run_events'").run()
}
describe("playbook migration", () => {
	it("dry-runs, preserves DB and WAL bytes, then migrates exact data, ordering and high-water", () => {
		seed()
		const original = readFileSync(join(root, "app.sqlite")),
			wal = readFileSync(join(root, "app.sqlite-wal"))
		const dry = migratePlaybookRuntime(root, { dryRun: true })
		expect(dry).toMatchObject({ queueItems: 1, runs: 1, steps: 1, events: 1, nextEventId: 501, warnings: [] })
		expect(existsSync(join(root, "playbook-runtime"))).toBe(false)
		migratePlaybookRuntime(root)
		expect(migratePlaybookRuntime(root, { verify: true }).fingerprint).toBe(dry.fingerprint)
		expect(readFileSync(join(root, "app.sqlite"))).toEqual(original)
		expect(readFileSync(join(root, "app.sqlite-wal"))).toEqual(wal)
		expect(db.prepare("SELECT * FROM app_settings").all()).toHaveLength(1)
		const app = createAppStore(root)
		expect(app.getWorkItem("request/../1")).toMatchObject({
			inputs: { native: [true, null, 4], string: "[1]" },
			reasoningEffort: "custom",
			createdAt: 8,
			updatedAt: 9,
			status: "done",
		})
		expect(app.getPlaybookRun("run/../1")).toMatchObject({
			runAsUserId: "missing-user",
			mode: "scheduled",
			outputArtifacts: [{ asset_id: "same-id" }],
			inputs: { nested: { a: true } },
		})
		expect(app.getPlaybookStepOutput("run/../1", "loop/0/a/..")).toBe('{"media_id":"same-id"}')
		expect(app.getPlaybookRunOutput("run/../1")).toMatchObject({
			label: "Exact label",
			output: '{"media_id":"same-id"}',
		})
		app.appendPlaybookRunEvent("run/../1", "next", {})
		expect(app.listPlaybookRunEvents("run/../1").map((e) => e.id)).toEqual([70, 501])
	})
	it("retains historical run insertion order when timestamps tie", () => {
		for (const id of ["z", "a", "b"])
			db.prepare(
				"INSERT INTO playbook_runs(id,playbook_id,mode,run_as_user_id,status,created_at,updated_at) VALUES(?,'p','manual','user-1','succeeded',10,11)",
			).run(id)
		migratePlaybookRuntime(root)
		expect(
			createAppStore(root)
				.listPlaybookRuns()
				.map((run) => run.id),
		).toEqual(["run/../1", "z", "a", "b"])
	})
	it("safely reruns and repairs a missing destination copy", () => {
		seed()
		migratePlaybookRuntime(root)
		const file = join(root, "playbook-runtime", queuePath("request/../1"), "meta.json")
		rmSync(file)
		migratePlaybookRuntime(root)
		migratePlaybookRuntime(root, { verify: true })
		expect(existsSync(file)).toBe(true)
	})
	it("preflights conflicts without overwriting any destination or original settings", () => {
		seed()
		migratePlaybookRuntime(root)
		const file = join(root, "playbook-runtime", runPath("run/../1"), "inputs.json")
		writeFileSync(file, '{"newer":"do not overwrite"}')
		const before = readFileSync(file)
		expect(() => migratePlaybookRuntime(root)).toThrow("Conflicting or newer")
		expect(readFileSync(file)).toEqual(before)
	})
	it("does not reset files once runtime has allocated newer IDs", () => {
		seed()
		migratePlaybookRuntime(root)
		const app = createAppStore(root)
		app.appendPlaybookRunEvent("run/../1", "new", {})
		app.close()
		expect(() => migratePlaybookRuntime(root)).toThrow("Conflicting or newer")
	})
	it("resumes an interrupted migration and publishes its guard only after verification", async () => {
		seed()
		const actual = await vi.importActual<typeof import("node:fs")>("node:fs")
		let count = 0
		vi.mocked(renameSync).mockImplementation((from, to) => {
			if (++count === 5) throw new Error("interrupted")
			actual.renameSync(from, to)
		})
		expect(() => migratePlaybookRuntime(root)).toThrow("interrupted")
		expect(existsSync(join(root, "playbook-runtime", "initialized"))).toBe(false)
		vi.mocked(renameSync).mockImplementation(actual.renameSync)
		migratePlaybookRuntime(root)
		expect(() => migratePlaybookRuntime(root, { verify: true })).not.toThrow()
	})
	it("reports missing output without inventing it and preserves all retained events", () => {
		seed()
		db.prepare("DELETE FROM playbook_run_events").run()
		const report = migratePlaybookRuntime(root)
		expect(report.warnings[0]).toContain("lacks durable string output")
		expect(createAppStore(root).getPlaybookStepOutput("run/../1", "loop/0/a/..")).toBeNull()
	})
	it("reports orphan history before writing any destination", () => {
		db.pragma("foreign_keys=OFF")
		db.prepare(
			"INSERT INTO playbook_run_events(run_id,event_type,payload_json,created_at) VALUES('orphan','event','{}',1)",
		).run()
		expect(() => migratePlaybookRuntime(root)).toThrow("Orphan execution event")
		expect(existsSync(join(root, "playbook-runtime"))).toBe(false)
	})
	it("retains exact structural payloads and filename-safe IDs in the plan", () => {
		seed()
		const plan = migrationPlan(root)
		expect(plan.files.get(`${stepPath("run/../1", "loop/0/a/..")}/meta.json`)?.value).toMatchObject({
			stepId: "loop/0/a/..",
			idempotencyKey: "key:1",
		})
		expect(plan.source.events[0].payload).toEqual({
			output: '{"media_id":"same-id"}',
			nested: { a: [1, true] },
			label: "Exact label",
		})
	})
})
