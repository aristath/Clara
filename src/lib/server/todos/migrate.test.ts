import Database from "better-sqlite3"
import { createHash } from "node:crypto"
import { execFileSync } from "node:child_process"
import {
	existsSync,
	mkdtempSync,
	mkdirSync,
	readFileSync,
	readdirSync,
	rmSync,
	writeFileSync,
	chmodSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { migrateTodos, readTodoMigrationSource } from "./migrate"
import { createTodoStore } from "./store"
import { todoRelativePath } from "./records"

const fault = vi.hoisted(() => ({ path: "" }))
vi.mock("../files/atomic.ts", async () => {
	const actual = await vi.importActual<typeof import("../files/atomic.ts")>("../files/atomic.ts")
	return {
		...actual,
		writeAtomicFile: (...args: Parameters<typeof actual.writeAtomicFile>) => {
			if (fault.path && args[0].endsWith(fault.path)) throw new Error("migration interrupted")
			return actual.writeAtomicFile(...args)
		},
	}
})

let root: string
const destination = () => join(root, "shared/todos")
const digest = () =>
	createHash("sha256")
		.update(readFileSync(join(root, "todos.sqlite")))
		.digest("hex")
function fixture() {
	const db = new Database(join(root, "todos.sqlite"))
	db.exec(`CREATE TABLE todo_items (
		id INTEGER PRIMARY KEY AUTOINCREMENT, title TEXT, description TEXT, done INTEGER,
		priority TEXT, tags TEXT, due_at TEXT, metadata TEXT, sort_order REAL,
		created_at INTEGER, updated_at INTEGER, completed_at INTEGER, archived_at INTEGER,
		recurrence TEXT, recurrence_series_id TEXT, recurrence_parent_id INTEGER, recurrence_index INTEGER);
		CREATE TABLE todo_dependencies (todo_id INTEGER, depends_on_id INTEGER, created_at INTEGER);
		CREATE TABLE automation_event_outbox (event_id TEXT PRIMARY KEY, event_json TEXT, created_at INTEGER,
		 delivered_at INTEGER, attempts INTEGER, next_attempt_at INTEGER, last_error TEXT);`)
	const insert = db.prepare(
		`INSERT INTO todo_items VALUES (?, ?, 'Details', ?, 'high', '["first","second"]', ?, '{"nested":{"items":[1,true,"text"]}}', ?, 123, 456, ?, ?, ?, ?, ?, ?)`,
	)
	const rule = JSON.stringify({ "@type": "RecurrenceRule", frequency: "daily", count: 2 })
	const due = JSON.stringify({ year: 2026, month: 3, day: 28, hour: 9, timeZone: "Europe/Athens" })
	insert.run(1, "Recurring", 1, due, -2.5, 400, null, rule, "series", null, 0)
	insert.run(5, "Successor", 0, due, 1.25, null, null, rule, "series", 1, 1)
	insert.run(8, "Archived dependent", 0, null, 4.5, null, Date.UTC(2025, 11, 31, 23), null, null, null, 0)
	db.exec("INSERT INTO todo_dependencies VALUES (8,5,300)")
	insert.run(999, "Deleted high ID", 0, null, 3, null, null, null, null, null, 0)
	db.exec("DELETE FROM todo_items WHERE id=999")
	const event = db.prepare("INSERT INTO automation_event_outbox VALUES (?,?,1000,?,?,?,?)")
	event.run(
		"todo:pending",
		JSON.stringify({
			id: "todo:pending",
			kind: "todo",
			occurredAt: 900,
			payload: { event: "due", todoId: 5 },
			devicePubkey: "phone",
			lineageRuleIds: ["rule"],
		}),
		null,
		3,
		9000,
		"retry me",
	)
	event.run(
		"todo:delivered",
		JSON.stringify({
			id: "todo:delivered",
			kind: "todo",
			occurredAt: 900,
			payload: { event: "created", todoId: 1 },
		}),
		5000,
		1,
		2000,
		null,
	)
	db.close()
}
beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "todo-migrate-"))
	fixture()
})
afterEach(() => {
	fault.path = ""
	vi.restoreAllMocks()
	rmSync(root, { recursive: true, force: true })
})

describe("todo migration", () => {
	it("dry-runs without writes, preserves every value and relationship, and never writes the source", () => {
		const before = digest()
		expect(migrateTodos(root, { dryRun: true })).toMatchObject({ status: "would-migrate", todos: 3, events: 2 })
		expect(existsSync(join(root, "shared"))).toBe(false)
		const source = readTodoMigrationSource(root)
		expect(source.nextId).toBe(1000)
		expect(source.items[0].successorId).toBe(5)
		expect(migrateTodos(root)).toMatchObject({ status: "migrated", todos: 3, events: 2 })
		expect(migrateTodos(root, { verify: true }).status).toBe("verified")
		for (const item of source.items)
			expect(JSON.parse(readFileSync(join(destination(), todoRelativePath(item)), "utf8"))).toEqual(item)
		const store = createTodoStore(destination())
		expect(store.getSuccessor(1)?.id).toBe(5)
		expect(store.outbox.pending(9000)).toEqual([source.events.find((entry) => entry.deliveredAt === null)])
		expect(store.createItem({ title: "After cutover" }).id).toBe(1000)
		expect(digest()).toBe(before)
	})

	it.each(["/active/1.json.bak", "/active/5.json", "/initialized"])(
		"resumes interruption at %s without duplicating data",
		(path) => {
			const before = digest()
			fault.path = path
			expect(() => migrateTodos(root)).toThrow("interrupted")
			fault.path = ""
			expect(migrateTodos(root).status).toBe("migrated")
			expect(migrateTodos(root, { verify: true }).status).toBe("verified")
			expect(createTodoStore(destination()).snapshotItems()).toHaveLength(3)
			expect(digest()).toBe(before)
		},
	)

	it("preserves newer partial destinations and does not publish a completion guard", () => {
		fault.path = "/active/5.json"
		expect(() => migrateTodos(root)).toThrow()
		fault.path = ""
		const path = join(destination(), "active/1.json")
		const newer = {
			...(JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>),
			title: "Newer destination",
			revision: 2,
		}
		writeFileSync(path, JSON.stringify(newer))
		expect(() => migrateTodos(root)).toThrow("differs")
		expect(JSON.parse(readFileSync(path, "utf8"))).toEqual(newer)
		expect(existsSync(join(destination(), "initialized"))).toBe(false)
	})

	it("refuses unexpected and relocated records before declaring migration complete", () => {
		fault.path = "/active/5.json"
		expect(() => migrateTodos(root)).toThrow()
		fault.path = ""
		mkdirSync(join(destination(), "archived/2026"), { recursive: true })
		writeFileSync(join(destination(), "archived/2026/1.json"), readFileSync(join(destination(), "active/1.json")))
		expect(() => migrateTodos(root)).toThrow("Unexpected")
		expect(existsSync(join(destination(), "initialized"))).toBe(false)
	})

	it("does not resurrect deleted tasks or replace edits when completed migration is rerun", () => {
		migrateTodos(root)
		const store = createTodoStore(destination())
		store.deleteItem(8)
		store.updateItem(5, { title: "Updated after cutover" })
		expect(migrateTodos(root).status).toBe("preserved-existing")
		expect(createTodoStore(destination()).getItem(8)).toBeNull()
		expect(store.getItem(5)?.title).toBe("Updated after cutover")
		expect(() => migrateTodos(root, { verify: true })).toThrow("mismatch")
	})

	it("verifies record values, backups, allocation state, pending operations and permissions", () => {
		migrateTodos(root)
		const path = join(destination(), "active/1.json")
		chmodSync(path, 0o644)
		expect(() => migrateTodos(root, { verify: true })).toThrow("private")
		chmodSync(path, 0o600)
		writeFileSync(join(destination(), "operations/unexpected.json"), "{}", { mode: 0o600 })
		expect(() => migrateTodos(root, { verify: true })).toThrow("Unexpected")
	})

	it.each([
		"UPDATE todo_items SET tags='invalid' WHERE id=1",
		"UPDATE todo_items SET done=3 WHERE id=1",
		'UPDATE todo_items SET due_at=\'{"year":2026,"month":2,"day":31}\' WHERE id=1',
		"INSERT INTO todo_dependencies VALUES (5,8,100)",
		"INSERT INTO todo_dependencies VALUES (777,1,100)",
		"UPDATE automation_event_outbox SET event_id='mismatch' WHERE event_id='todo:pending'",
	])("rejects malformed source without creating destination files: %s", (sql) => {
		const db = new Database(join(root, "todos.sqlite"))
		db.exec(sql)
		db.close()
		expect(() => migrateTodos(root)).toThrow()
		expect(existsSync(join(root, "shared"))).toBe(false)
	})

	it("supports an empty legacy store but distinguishes a missing table or database", () => {
		const db = new Database(join(root, "todos.sqlite"))
		db.exec("DELETE FROM todo_dependencies; DELETE FROM todo_items; DELETE FROM automation_event_outbox")
		db.close()
		expect(migrateTodos(root)).toMatchObject({ todos: 0, events: 0 })
		expect(createTodoStore(destination()).createItem({ title: "Not ID 1" }).id).toBe(1000)
		rmSync(join(root, "todos.sqlite"))
		expect(() => migrateTodos(root, { dryRun: true })).toThrow()
		expect(existsSync(join(root, "todos.sqlite"))).toBe(false)
	})

	it("runs the actual CLI with native Node and requires no application aliases or services", () => {
		const before = digest()
		const command = (mode?: string) =>
			JSON.parse(
				execFileSync(process.execPath, ["scripts/migrate-todos.mjs", "--root", root, ...(mode ? [mode] : [])], {
					cwd: process.cwd(),
					encoding: "utf8",
				}),
			) as { status: string }
		expect(command("--dry-run").status).toBe("would-migrate")
		expect(command().status).toBe("migrated")
		expect(command("--verify").status).toBe("verified")
		expect(digest()).toBe(before)
		expect(readdirSync(join(destination(), "outbox"))).toHaveLength(4)
	})
})
