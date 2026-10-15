import Database from "better-sqlite3"
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync, existsSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { afterEach, beforeEach, expect, it } from "vitest"
import { ensureAutomationLocalExecutionSchema } from "./legacy-fixture"
import { migrateAutomations, readAutomationMigrationSource } from "./migrate"
import { closeAutomationFiles, relativeRecord } from "./files"
import { createAutomationStore } from "./store"
import { pendingAutomationEvents } from "./event-outbox"
let root: string, dir: string, db: InstanceType<typeof Database>
const id = "11111111-1111-4111-8111-111111111111"
beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "clara-automation-migrate-"))
	dir = join(root, "users", "retained-user")
	mkdirSync(dir, { recursive: true })
	db = new Database(join(dir, ".state.sqlite"))
	db.pragma("journal_mode=WAL")
	ensureAutomationLocalExecutionSchema(db)
	db.prepare("INSERT INTO automation_rules VALUES(?,?,1,NULL,?,?,?,0,90,'user',1000,2000,7,NULL,2000)").run(
		id,
		"Exact name",
		'{"kind":"clara","eventTypes":["chat.finished"]}',
		'{"kind":"record"}',
		"observation",
	)
	db.prepare(
		"INSERT INTO automation_runs VALUES(?,?,?,7,NULL,'event:old','clara',?,?,'observation','observed',2000,2000,?,NULL)",
	).run(
		"22222222-2222-4222-8222-222222222222",
		id,
		"Original frozen name",
		'{"value":"αβγ"}',
		'{"kind":"record"}',
		'{"saved":true}',
	)
	db.exec(
		"CREATE TABLE automation_event_outbox(event_id TEXT PRIMARY KEY,event_json TEXT,created_at INTEGER,delivered_at INTEGER,attempts INTEGER,next_attempt_at INTEGER,last_error TEXT)",
	)
	const event = {
		id: "pending/unsafe:id",
		kind: "clara",
		occurredAt: 3000,
		payload: { eventType: "chat.finished", text: "exact" },
	}
	db.prepare("INSERT INTO automation_event_outbox VALUES(?,?,3100,NULL,3,4100,'retry')").run(
		event.id,
		JSON.stringify(event),
	)
})
afterEach(() => {
	db.close()
	closeAutomationFiles()
	rmSync(root, { recursive: true, force: true })
})
it("migrates a live WAL snapshot exactly, preserves originals, and supports dry-run/verify/rerun", () => {
	const before = readFileSync(join(dir, ".state.sqlite")),
		wal = readFileSync(join(dir, ".state.sqlite-wal"))
	expect(migrateAutomations(root, { dryRun: true }).users[0]).toMatchObject({
		rules: 1,
		runs: 1,
		events: 1,
		grants: 0,
	})
	expect(existsSync(join(dir, "automations"))).toBe(false)
	migrateAutomations(root)
	expect(migrateAutomations(root, { verify: true }).mode).toBe("verify")
	migrateAutomations(root)
	expect(readFileSync(join(dir, ".state.sqlite"))).toEqual(before)
	expect(readFileSync(join(dir, ".state.sqlite-wal"))).toEqual(wal)
	const store = createAutomationStore(join(dir, "automations"))
	expect(store.getRule(id)).toMatchObject({ revision: 7, lastFiredAt: 2000 })
	expect(store.listRuns(id)[0]).toMatchObject({
		ruleName: "Original frozen name",
		ruleRevision: 7,
		triggerPayload: { value: "αβγ" },
		result: { saved: true },
	})
	expect(pendingAutomationEvents(store, 4100)[0]).toMatchObject({
		attempts: 3,
		nextAttemptAt: 4100,
		lastError: "retry",
	})
})
it("resumes interrupted publication but protects newer runtime records", () => {
	migrateAutomations(root)
	rmSync(join(dir, "automations", "initialized"))
	rmSync(join(dir, "automations", relativeRecord("rules", id), "body.json.bak"))
	migrateAutomations(root)
	const store = createAutomationStore(join(dir, "automations"))
	store.updateRule(id, { name: "Newer" }, 7, 8000)
	closeAutomationFiles()
	expect(() => migrateAutomations(root)).toThrow("Conflicting/newer")
	expect(readFileSync(join(dir, "automations", relativeRecord("rules", id), "meta.json"), "utf8")).toContain("Newer")
})
it("preflights all users before publishing", () => {
	const other = join(root, "users", "z-conflict", "automations")
	mkdirSync(other, { recursive: true })
	writeFileSync(join(other, "unexpected.json"), "preserve me")
	expect(() => migrateAutomations(root)).toThrow("Conflicting/newer")
	expect(existsSync(join(dir, "automations"))).toBe(false)
	rmSync(join(root, "users", "z-conflict"), { recursive: true })
})
it("reports corrupt event identity before creating destination files", () => {
	db.prepare("UPDATE automation_event_outbox SET event_id='wrong'").run()
	expect(() => readAutomationMigrationSource(dir)).toThrow("identity mismatch")
	expect(existsSync(join(dir, "automations"))).toBe(false)
})

it("preserves historical revoked grant snapshots and digests independently of the current rule", () => {
	db.prepare("INSERT INTO automation_local_grants VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)").run(
		"33333333-3333-4333-8333-333333333333",
		id,
		"phone",
		3,
		"Historical granted name",
		'{"kind":"charging","state":"connected"}',
		'{"kind":"phone_command","commandKind":"flashlight_set","payload":{"enabled":true}}',
		"execution",
		4000,
		30,
		"original-digest",
		1400,
		1800,
	)
	migrateAutomations(root)
	const store = createAutomationStore(join(dir, "automations"))
	expect(store.files.read("grants", "33333333-3333-4333-8333-333333333333")).toMatchObject({
		rule_revision: 3,
		rule_name: "Historical granted name",
		rule_digest: "original-digest",
		issued_at: 1400,
		revoked_at: 1800,
		cooldown_ms: 4000,
		trigger_json: '{"kind":"charging","state":"connected"}',
	})
})
it("rejects missing frozen snapshots without substituting the current rule", () => {
	db.exec(
		"ALTER TABLE automation_runs RENAME TO prior_runs; CREATE TABLE automation_runs AS SELECT * FROM prior_runs; UPDATE automation_runs SET rule_name=NULL",
	)
	expect(() => migrateAutomations(root)).toThrow("Missing historical rule snapshot")
	expect(existsSync(join(dir, "automations"))).toBe(false)
})
