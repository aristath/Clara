import Database from "better-sqlite3"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it, vi } from "vitest"
import { pendingAutomationEvents } from "../automations/event-outbox"
import { createTodoDb } from "./store"

afterEach(() => vi.useRealTimers())

describe("todo store", () => {
	it("commits typed mutation events with trusted provenance", () => {
		vi.useFakeTimers()
		const todo = createTodoDb(":memory:")
		const lineage = ["11111111-1111-4111-8111-111111111111"]
		try {
			vi.setSystemTime(1_000)
			const item = todo.createItem(
				{
					title: "Call dentist",
					description: "Ask about Thursday",
					priority: "high",
					tags: ["calls", "health"],
					dueAt: { year: 2026, month: 8, day: 31, hour: 9, timeZone: "Europe/Athens" },
				},
				{ devicePubkey: "phone-a", automationLineage: lineage },
			)
			vi.setSystemTime(2_000)
			todo.updateItem(item.id, { description: "Ask for Maria" }, { devicePubkey: "phone-a" })
			vi.setSystemTime(3_000)
			todo.updateItem(item.id, { done: true })
			vi.setSystemTime(4_000)
			todo.updateItem(item.id, { done: false })

			const events = pendingAutomationEvents(todo.db, 4_000).map((entry) => entry.event)
			expect(events.map((event) => event.payload.event)).toEqual(["created", "updated", "completed", "reopened"])
			expect(events[0]).toMatchObject({
				kind: "todo",
				occurredAt: 1_000,
				devicePubkey: "phone-a",
				lineageRuleIds: lineage,
				payload: {
					event: "created",
					todoId: item.id,
					title: "Call dentist",
					description: "Ask about Thursday",
					priority: "high",
					tags: ["calls", "health"],
					dueAt: { year: 2026, month: 8, day: 31, hour: 9, timeZone: "Europe/Athens" },
					source: "android",
				},
			})
			expect(events[2]?.payload.done).toBe(true)
			expect(events[3]?.payload.done).toBe(false)
		} finally {
			todo.db.close()
		}
	})

	it("rolls back the todo when its durable event cannot be committed", () => {
		const todo = createTodoDb(":memory:")
		try {
			todo.db.exec(`
				CREATE TRIGGER reject_todo_event
				BEFORE INSERT ON automation_event_outbox
				BEGIN
					SELECT RAISE(ABORT, 'outbox unavailable');
				END
			`)
			expect(() => todo.createItem({ title: "Never half-commit" })).toThrow("outbox unavailable")
			expect(todo.queryItems({ archived: "all" })).toEqual([])
		} finally {
			todo.db.close()
		}
	})

	it("emits one created event for a new recurrence successor and updates dependents after deletion", () => {
		vi.useFakeTimers()
		vi.setSystemTime(1_000)
		const todo = createTodoDb(":memory:")
		try {
			const dependency = todo.createItem({ title: "Dependency" })
			const recurring = todo.createItem({
				title: "Daily task",
				dependencyIds: [dependency.id],
				dueAt: { year: 2026, month: 8, day: 28, hour: 9 },
				recurrence: { "@type": "RecurrenceRule", frequency: "daily", count: 2 },
			})
			vi.setSystemTime(2_000)
			todo.updateItem(dependency.id, { done: true })
			todo.updateItem(recurring.id, { done: true })
			todo.updateItem(recurring.id, { done: true })
			const successor = todo
				.queryItems({ archived: "all" })
				.find((item) => item.recurrenceParentId === recurring.id)
			expect(successor).toBeDefined()

			vi.setSystemTime(3_000)
			todo.deleteItem(dependency.id)
			const events = pendingAutomationEvents(todo.db, 3_000).map((entry) => entry.event)
			expect(
				events.filter((event) => event.payload.event === "created" && event.payload.todoId === successor?.id),
			).toHaveLength(1)
			const dependencyUpdates = events.filter(
				(event) => event.occurredAt === 3_000 && event.payload.event === "updated",
			)
			expect(dependencyUpdates.map((event) => event.payload.todoId).sort()).toEqual(
				[recurring.id, successor!.id].sort(),
			)
			expect(dependencyUpdates.every((event) => JSON.stringify(event.payload.dependencyIds) === "[]")).toBe(true)
		} finally {
			todo.db.close()
		}
	})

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
