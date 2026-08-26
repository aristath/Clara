import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { __setTodoHandleForTests, createTodoDb, type TodoHandle } from "../todos/store"
import { todoTools } from "./todos"

let todo: TodoHandle

function tool(name: string) {
	const found = todoTools.find((entry) => entry.name === name)
	if (!found) throw new Error(`${name} tool missing`)
	return found
}

describe("todo tools", () => {
	beforeEach(() => {
		todo = createTodoDb(":memory:")
		__setTodoHandleForTests(todo)
	})

	afterEach(() => {
		__setTodoHandleForTests(null)
		todo.db.close()
	})

	it("adds a todo with priority, tags, and a due date", async () => {
		const created = await tool("todo_add").execute({
			title: "File taxes",
			description: "Gather receipts first",
			priority: "high",
			tags: ["finance", "finance", "deadline"],
			due_at: { year: 2026, month: 6, day: 30 },
		})

		expect(created).toMatchObject({
			ok: true,
			data: {
				item: expect.objectContaining({
					id: 1,
					title: "File taxes",
					done: false,
					priority: "high",
					tags: ["finance", "deadline"],
					due_at: { year: 2026, month: 6, day: 30 },
				}) as unknown,
			},
		})
	})

	it("completes and reopens a todo, tracking completed_at", async () => {
		await tool("todo_add").execute({ title: "Walk the dog" })

		const done = await tool("todo_complete").execute({ id: 1 })
		expect(done).toMatchObject({ ok: true, data: { item: expect.objectContaining({ done: true }) as unknown } })
		const doneItem = (done as unknown as { data: { item: { completed_at: number | null } } }).data.item
		expect(doneItem.completed_at).toBeTypeOf("number")

		const reopened = await tool("todo_complete").execute({ id: 1, done: false })
		expect(reopened).toMatchObject({
			ok: true,
			data: { item: expect.objectContaining({ done: false, completed_at: null }) as unknown },
		})
	})

	it("queries todos by text and by done state", async () => {
		await tool("todo_add").execute({ title: "Buy milk", tags: ["groceries"] })
		await tool("todo_add").execute({ title: "Buy bread", tags: ["groceries"] })
		await tool("todo_complete").execute({ id: 1 })

		const open = await tool("todo_query").execute({ done: false })
		expect(open).toMatchObject({
			ok: true,
			data: { items: [expect.objectContaining({ id: 2, title: "Buy bread" })] },
		})

		const byText = await tool("todo_query").execute({ query: "milk" })
		expect(byText).toMatchObject({
			ok: true,
			data: { items: [expect.objectContaining({ id: 1, title: "Buy milk" })] },
		})
	})

	it("shows, changes, and removes todos", async () => {
		await tool("todo_add").execute({ title: "Draft report" })

		const shown = await tool("todo_show").execute({ id: 1 })
		expect(shown).toMatchObject({
			ok: true,
			data: { item: expect.objectContaining({ id: 1, title: "Draft report" }) as unknown },
		})

		const changed = await tool("todo_change").execute({
			id: 1,
			title: "Finish report",
			priority: "urgent",
			due_at: null,
		})
		expect(changed).toMatchObject({
			ok: true,
			data: {
				item: expect.objectContaining({
					id: 1,
					title: "Finish report",
					priority: "urgent",
					due_at: null,
				}) as unknown,
			},
		})

		const removed = await tool("todo_remove").execute({ id: 1 })
		expect(removed).toMatchObject({ ok: true, data: { id: 1, deleted: true } })

		const missing = await tool("todo_show").execute({ id: 1 })
		expect(missing).toMatchObject({ ok: false, data: { id: 1, found: false } })
	})

	it("adds, changes, and queries todo dependencies", async () => {
		await tool("todo_add").execute({ title: "Collect requirements" })
		await tool("todo_add").execute({ title: "Write implementation", dependency_ids: [1, 1] })

		const shown = await tool("todo_show").execute({ id: 2 })
		expect(shown).toMatchObject({
			ok: true,
			data: { item: expect.objectContaining({ id: 2, dependency_ids: [1] }) as unknown },
		})

		expect(() => tool("todo_change").execute({ id: 1, dependency_ids: [2] })).toThrow(
			"todo dependencies cannot contain cycles",
		)
		expect(() => tool("todo_change").execute({ id: 2, dependency_ids: [2] })).toThrow(
			"todo cannot depend on itself",
		)
		expect(() => tool("todo_add").execute({ title: "Ghost blocker", dependency_ids: [99] })).toThrow(
			"dependency todo 99 does not exist",
		)

		const query = await tool("todo_query").execute({ query: "1" })
		expect(query).toMatchObject({
			ok: true,
			data: { items: [expect.objectContaining({ id: 2, dependency_ids: [1] })] },
		})

		expect(() => tool("todo_complete").execute({ id: 2 })).toThrow("todo is blocked by incomplete dependencies: 1")
		await tool("todo_complete").execute({ id: 1 })
		expect(await tool("todo_complete").execute({ id: 2 })).toMatchObject({
			ok: true,
			data: { item: expect.objectContaining({ id: 2, done: true }) as unknown },
		})
		await tool("todo_complete").execute({ id: 1, done: false })
		expect(await tool("todo_change").execute({ id: 2, title: "Revise implementation" })).toMatchObject({
			ok: true,
			data: {
				item: expect.objectContaining({ id: 2, title: "Revise implementation", done: true }) as unknown,
			},
		})
		expect(await tool("todo_change").execute({ id: 2, dependency_ids: [1] })).toMatchObject({ ok: true })
		await tool("todo_add").execute({ title: "Unfinished review" })
		expect(() => tool("todo_change").execute({ id: 2, dependency_ids: [1, 3] })).toThrow(
			"todo is blocked by incomplete dependencies: 1, 3",
		)

		await tool("todo_remove").execute({ id: 1 })
		const unblocked = await tool("todo_show").execute({ id: 2 })
		expect(unblocked).toMatchObject({
			ok: true,
			data: { item: expect.objectContaining({ id: 2, dependency_ids: [] }) as unknown },
		})
	})

	it("rejects invalid priorities and due dates", () => {
		// Validation throws synchronously from the (synchronous) tool handler; the registry
		// awaits at an async boundary so callers still see a rejection.
		expect(() => tool("todo_add").execute({ title: "Bad priority", priority: "huge" })).toThrow()
		expect(() =>
			tool("todo_add").execute({ title: "Bad date", due_at: { year: 2026, month: 2, day: 30 } }),
		).toThrow()
	})

	it("creates recurring todos, reports the next occurrence, and archives them", async () => {
		const created = await tool("todo_add").execute({
			title: "Medication",
			due_at: { year: 2026, month: 8, day: 27, hour: 9, timeZone: "Europe/Athens" },
			recurrence: { "@type": "RecurrenceRule", frequency: "daily", count: 2 },
		})
		expect(created).toMatchObject({
			ok: true,
			data: {
				item: expect.objectContaining({
					due_at: { year: 2026, month: 8, day: 27, hour: 9, timeZone: "Europe/Athens" },
					recurrence: { "@type": "RecurrenceRule", frequency: "daily", count: 2 },
					recurrence_index: 0,
					archived_at: null,
				}) as unknown,
			},
		})

		const completed = await tool("todo_complete").execute({ id: 1 })
		expect(completed).toMatchObject({
			ok: true,
			data: {
				next_item: expect.objectContaining({
					due_at: { year: 2026, month: 8, day: 28, hour: 9, timeZone: "Europe/Athens" },
					recurrence: { "@type": "RecurrenceRule", frequency: "daily", count: 1 },
					recurrence_parent_id: 1,
					recurrence_index: 1,
				}) as unknown,
			},
		})

		await tool("todo_change").execute({ id: 2, archived: true })
		expect(await tool("todo_query").execute({ archived: "active", done: false })).toMatchObject({
			data: { items: [] },
		})
		const archived = await tool("todo_query").execute({ archived: "archived", done: false })
		expect(archived).toMatchObject({
			data: { items: [expect.objectContaining({ id: 2 }) as unknown] },
		})
		const archivedItem = (archived as unknown as { data: { items: { archived_at: unknown }[] } }).data.items[0]
		expect(archivedItem?.archived_at).toBeTypeOf("number")
	})
})
