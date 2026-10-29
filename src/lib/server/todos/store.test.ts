import * as dates from "../events/model"
import { afterEach, describe, expect, it, vi } from "vitest"
import { createTodoStore } from "./store"

afterEach(() => vi.useRealTimers())

describe("todo store", () => {
	it("commits typed mutation events with trusted provenance", async () => {
		vi.useFakeTimers()
		const todo = createTodoStore(":memory:")
		const lineage = ["11111111-1111-4111-8111-111111111111"]
		vi.setSystemTime(1_000)
		const item = await todo.createItem(
			{
				title: "Call dentist",
				description: "Ask about Thursday",
				priority: "high",
				tags: ["calls", "health"],
				dueAt: { year: 2026, month: 8, day: 31, hour: 9, timeZone: "Europe/Athens" },
			},
			{ automationLineage: lineage },
		)
		vi.setSystemTime(2_000)
		await todo.updateItem(item.id, { description: "Ask for Maria" }, {})
		vi.setSystemTime(3_000)
		await todo.updateItem(item.id, { done: true })
		vi.setSystemTime(4_000)
		await todo.updateItem(item.id, { done: false })

		const events = todo.outbox.pending(4_000).map((entry) => entry.event)
		expect(events.map((event) => event.payload.event)).toEqual(["created", "updated", "completed", "reopened"])
		expect(events[0]).toMatchObject({
			kind: "todo",
			occurredAt: 1_000,
			lineageRuleIds: lineage,
			payload: {
				event: "created",
				todoId: item.id,
				title: "Call dentist",
				description: "Ask about Thursday",
				priority: "high",
				tags: ["calls", "health"],
				dueAt: { year: 2026, month: 8, day: 31, hour: 9, timeZone: "Europe/Athens" },
				source: "core",
			},
		})
		expect(events[2]?.payload.done).toBe(true)
		expect(events[3]?.payload.done).toBe(false)
	})

	it("rolls back the todo when its durable event cannot be committed", async () => {
		const todo = createTodoStore(":memory:")
		const original = todo.files.records.write.bind(todo.files.records)
		vi.spyOn(todo.files.records, "write").mockImplementation((path, ...args) => {
			if (path.startsWith("operations/")) throw new Error("outbox unavailable")
			return original(path, ...args)
		})
		await expect((async () => await todo.createItem({ title: "Never half-commit" }))()).rejects.toThrow(
			"outbox unavailable",
		)
		expect(todo.queryItems({ archived: "all" })).toEqual([])
	})

	it("retains concurrent edits and creates one successor for overlapping completion requests", async () => {
		const todo = createTodoStore(":memory:")
		const source = await todo.createItem({
			title: "Repeat",
			dueAt: { year: 2026, month: 1, day: 1 },
			recurrence: { "@type": "RecurrenceRule", frequency: "daily", count: 3 },
		})
		await Promise.all([
			todo.updateItem(source.id, { title: "Edited" }),
			todo.updateItem(source.id, { description: "Retained" }),
		])
		expect(todo.getItem(source.id)).toMatchObject({ title: "Edited", description: "Retained" })
		await Promise.all([todo.updateItem(source.id, { done: true }), todo.updateItem(source.id, { done: true })])
		const successors = todo.queryItems({ archived: "all" }).filter((item) => item.recurrenceParentId === source.id)
		expect(successors).toHaveLength(1)
		expect(successors[0]).toMatchObject({
			title: "Edited",
			description: "Retained",
			dueAt: { year: 2026, month: 1, day: 2 },
		})
	})

	it("rechecks dependencies if they change while a completed task's successor is calculated", async () => {
		const todo = createTodoStore(":memory:")
		const dependency = await todo.createItem({ title: "Dependency", done: true })
		const next = vi.spyOn(dates, "nextRecurrenceDateParts").mockImplementation(async () => {
			await todo.updateItem(dependency.id, { done: false })
			return { year: 2026, month: 1, day: 2 }
		})
		try {
			await expect(
				todo.createItem({
					title: "Blocked repeat",
					done: true,
					dependencyIds: [dependency.id],
					dueAt: { year: 2026, month: 1, day: 1 },
					recurrence: { "@type": "RecurrenceRule", frequency: "daily", count: 2 },
				}),
			).rejects.toThrow("blocked")
			expect(todo.queryItems({ archived: "all" }).map((item) => item.title)).toEqual(["Dependency"])
		} finally {
			next.mockRestore()
		}
	})

	it("emits one created event for a new recurrence successor and updates dependents after deletion", async () => {
		vi.useFakeTimers()
		vi.setSystemTime(1_000)
		const todo = createTodoStore(":memory:")
		const dependency = await todo.createItem({ title: "Dependency" })
		const recurring = await todo.createItem({
			title: "Daily task",
			dependencyIds: [dependency.id],
			dueAt: { year: 2026, month: 8, day: 28, hour: 9 },
			recurrence: { "@type": "RecurrenceRule", frequency: "daily", count: 2 },
		})
		vi.setSystemTime(2_000)
		await todo.updateItem(dependency.id, { done: true })
		await todo.updateItem(recurring.id, { done: true })
		await todo.updateItem(recurring.id, { done: true })
		const successor = todo.queryItems({ archived: "all" }).find((item) => item.recurrenceParentId === recurring.id)
		expect(successor).toBeDefined()

		vi.setSystemTime(3_000)
		todo.deleteItem(dependency.id)
		const events = todo.outbox.pending(3_000).map((entry) => entry.event)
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
	})

	it("archives without deleting and keeps archived items out of the active query", async () => {
		vi.useFakeTimers()
		vi.setSystemTime(1_000)
		const todo = createTodoStore(":memory:")
		const active = await todo.createItem({ title: "Active" })
		const archived = await todo.createItem({ title: "Archived" })
		vi.setSystemTime(2_000)
		const changed = await todo.updateItem(archived.id, { archived: true })

		expect(changed?.archivedAt).toBe(2_000)
		expect(todo.queryItems().map((item) => item.id)).toEqual([active.id])
		expect(todo.queryItems({ archived: true }).map((item) => item.id)).toEqual([archived.id])
		expect(todo.queryItems({ archived: "all" }).map((item) => item.id)).toEqual([active.id, archived.id])

		vi.setSystemTime(3_000)
		expect((await todo.updateItem(archived.id, { archived: false }))?.archivedAt).toBeNull()
		expect(todo.queryItems().map((item) => item.id)).toEqual([active.id, archived.id])
	})

	it("creates each recurring occurrence exactly once in calendar order", async () => {
		vi.useFakeTimers()
		vi.setSystemTime(1_000)
		const todo = createTodoStore(":memory:")
		const first = await todo.createItem({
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
		await todo.updateItem(first.id, { done: true })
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
		await todo.updateItem(first.id, { done: true })
		await todo.updateItem(first.id, { done: false })
		await todo.updateItem(first.id, { done: true })
		expect(
			todo.queryItems({ archived: "all" }).filter((item) => item.recurrenceParentId === first.id),
		).toHaveLength(1)

		vi.setSystemTime(3_000)
		await todo.updateItem(second!.id, { done: true })
		const third = todo.queryItems({ archived: "all" }).find((item) => item.recurrenceParentId === second!.id)
		expect(third).toMatchObject({
			dueAt: { year: 2026, month: 3, day: 30, hour: 9, minute: 30, timeZone: "Europe/Athens" },
			recurrence: { "@type": "RecurrenceRule", frequency: "daily", count: 1 },
			recurrenceIndex: 2,
		})

		await todo.updateItem(third!.id, { done: true })
		expect(todo.queryItems({ archived: "all" })).toHaveLength(3)
	})

	it("requires a concrete due date for recurrence and validates its shared rule dialect", async () => {
		const todo = createTodoStore(":memory:")
		await expect(
			(async () =>
				await todo.createItem({
					title: "Missing date",
					recurrence: { "@type": "RecurrenceRule", frequency: "weekly" },
				}))(),
		).rejects.toThrow("recurrence requires due_at")
		await expect(
			(async () =>
				await todo.createItem({
					title: "Bad rule",
					dueAt: { year: 2026, month: 8, day: 27 },
					recurrence: { frequency: "sometimes" },
				}))(),
		).rejects.toThrow("unsupported recurrence frequency")
		await expect(
			(async () =>
				await todo.createItem({
					title: "Bad zone",
					dueAt: { year: 2026, month: 8, day: 27, hour: 9, timeZone: "Moon/Sea" },
				}))(),
		).rejects.toThrow("invalid time zone")
	})
})
