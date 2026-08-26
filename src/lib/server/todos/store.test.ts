import Database from "better-sqlite3"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it, vi } from "vitest"
import { createTodoDb } from "./store"

afterEach(() => vi.useRealTimers())

describe("todo store", () => {
	it("archives without deleting and keeps archived items out of the active query", () => {
		vi.useFakeTimers()
		vi.setSystemTime(1_000)
		const todo = createTodoDb(":memory:")
		try {
			const active = todo.createItem({ title: "Active" })
			const archived = todo.createItem({ title: "Archived" })
			vi.setSystemTime(2_000)
			const changed = todo.updateItem(archived.id, { archived: true })

			expect(changed?.archivedAt).toBe(2_000)
			expect(todo.queryItems().map((item) => item.id)).toEqual([active.id])
			expect(todo.queryItems({ archived: true }).map((item) => item.id)).toEqual([archived.id])
			expect(todo.queryItems({ archived: "all" }).map((item) => item.id)).toEqual([active.id, archived.id])

			vi.setSystemTime(3_000)
			expect(todo.updateItem(archived.id, { archived: false })?.archivedAt).toBeNull()
			expect(todo.queryItems().map((item) => item.id)).toEqual([active.id, archived.id])
		} finally {
			todo.db.close()
		}
	})

	it("creates each recurring occurrence exactly once in calendar order", () => {
		vi.useFakeTimers()
		vi.setSystemTime(1_000)
		const todo = createTodoDb(":memory:")
		try {
			const first = todo.createItem({
				title: "Morning medicine",
				description: "With breakfast",
				tags: ["health"],
				dueAt: { year: 2026, month: 3, day: 28, hour: 9, minute: 30, timeZone: "Europe/Athens" },
				recurrence: { "@type": "RecurrenceRule", frequency: "daily", count: 3 },
				metadata: { reminderMinutesBefore: 15 },
				sortOrder: 7,
			})

			expect(first.recurrenceSeriesId).toBeTypeOf("string")
			expect(first.recurrenceIndex).toBe(0)
			expect(first.recurrenceParentId).toBeNull()

			vi.setSystemTime(2_000)
			todo.updateItem(first.id, { done: true })
			const second = todo.queryItems({ archived: "all" }).find((item) => item.recurrenceParentId === first.id)
			expect(second).toMatchObject({
				title: "Morning medicine",
				description: "With breakfast",
				done: false,
				tags: ["health"],
				dueAt: { year: 2026, month: 3, day: 29, hour: 9, minute: 30, timeZone: "Europe/Athens" },
				recurrence: { "@type": "RecurrenceRule", frequency: "daily", count: 2 },
				recurrenceSeriesId: first.recurrenceSeriesId,
				recurrenceIndex: 1,
				metadata: { reminderMinutesBefore: 15 },
				sortOrder: 7,
			})

			// Retries, reopen, and re-completion must not create a duplicate successor.
			todo.updateItem(first.id, { done: true })
			todo.updateItem(first.id, { done: false })
			todo.updateItem(first.id, { done: true })
			expect(
				todo.queryItems({ archived: "all" }).filter((item) => item.recurrenceParentId === first.id),
			).toHaveLength(1)

			vi.setSystemTime(3_000)
			todo.updateItem(second!.id, { done: true })
			const third = todo.queryItems({ archived: "all" }).find((item) => item.recurrenceParentId === second!.id)
			expect(third).toMatchObject({
				dueAt: { year: 2026, month: 3, day: 30, hour: 9, minute: 30, timeZone: "Europe/Athens" },
				recurrence: { "@type": "RecurrenceRule", frequency: "daily", count: 1 },
				recurrenceIndex: 2,
			})

			todo.updateItem(third!.id, { done: true })
			expect(todo.queryItems({ archived: "all" })).toHaveLength(3)
		} finally {
			todo.db.close()
		}
	})

	it("requires a concrete due date for recurrence and validates its shared rule dialect", () => {
		const todo = createTodoDb(":memory:")
		try {
			expect(() =>
				todo.createItem({
					title: "Missing date",
					recurrence: { "@type": "RecurrenceRule", frequency: "weekly" },
				}),
			).toThrow("recurrence requires due_at")
			expect(() =>
				todo.createItem({
					title: "Bad rule",
					dueAt: { year: 2026, month: 8, day: 27 },
					recurrence: { frequency: "sometimes" },
				}),
			).toThrow("recurrence @type must be RecurrenceRule")
			expect(() =>
				todo.createItem({
					title: "Bad zone",
					dueAt: { year: 2026, month: 8, day: 27, hour: 9, timeZone: "Moon/Sea" },
				}),
			).toThrow("due_at.timeZone must be an IANA time-zone identifier")
		} finally {
			todo.db.close()
		}
	})

	it("migrates existing todo databases without changing their items", () => {
		const dir = mkdtempSync(join(tmpdir(), "clara-todo-lifecycle-migration-"))
		const path = join(dir, "todos.sqlite")
		try {
			const legacy = new Database(path)
			legacy.exec(`
				CREATE TABLE todo_items (
					id INTEGER PRIMARY KEY AUTOINCREMENT,
					title TEXT NOT NULL,
					description TEXT NOT NULL DEFAULT '',
					done INTEGER NOT NULL DEFAULT 0,
					priority TEXT NOT NULL DEFAULT 'normal',
					tags JSON NOT NULL DEFAULT '[]',
					due_at JSON,
					metadata JSON NOT NULL DEFAULT '{}',
					sort_order REAL NOT NULL DEFAULT 0,
					created_at INTEGER NOT NULL,
					updated_at INTEGER NOT NULL,
					completed_at INTEGER
				);
				INSERT INTO todo_items(title, due_at, created_at, updated_at)
				VALUES ('Legacy', '{"year":2026,"month":8,"day":27}', 10, 20);
			`)
			legacy.close()

			const migrated = createTodoDb(path)
			expect(migrated.getItem(1)).toMatchObject({
				title: "Legacy",
				dueAt: { year: 2026, month: 8, day: 27 },
				archivedAt: null,
				recurrence: null,
				recurrenceSeriesId: null,
				recurrenceParentId: null,
				recurrenceIndex: 0,
				createdAt: 10,
				updatedAt: 20,
			})
			migrated.db.close()
		} finally {
			rmSync(dir, { recursive: true, force: true })
		}
	})
})
