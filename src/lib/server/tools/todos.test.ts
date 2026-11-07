import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { TodoHandle } from "../todos/store"
import { isolatedToolHome } from "./isolated-tool-test-support"

let todo: TodoHandle

let home: Awaited<ReturnType<typeof isolatedToolHome>>
const tool = (name: string) => home.tool(name)
const callBuiltinTool = (name: string, args: Record<string, unknown>) => tool(name).execute(args)

describe("todo tools", () => {
	beforeEach(async () => {
		home = await isolatedToolHome()
		todo = (await import("../todos/store")).createTodoStore()
	})
	afterEach(() => home.close())

	it("adds a todo with priority, tags, and a due date", async () => {
		const created = await tool("todo_add").execute({
			title: "File taxes",
			description: "Gather receipts first",
			priority: "high",
			tags: ["finance", "finance", "deadline"],
			due_at: { year: 2026, month: 6, day: 30, timeZone: "Europe/Athens" },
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
					due_at: { year: 2026, month: 6, day: 30, timeZone: "Europe/Athens" },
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

	it("accepts string IDs and boolean spellings without treating false as true", async () => {
		for (let i = 1; i <= 61; i++) await todo.createItem({ title: `Todo ${i}` })
		expect(await tool("todo_complete").execute({ id: "61", done: "True" })).toMatchObject({
			ok: true,
			data: { item: { id: 61, done: true } },
		})
		expect(await tool("todo_complete").execute({ id: "61", done: "False" })).toMatchObject({
			ok: true,
			data: { item: { id: 61, done: false, completed_at: null } },
		})
		await expect(
			Promise.resolve().then(() => tool("todo_complete").execute({ id: "61", done: "maybe" })),
		).rejects.toThrow()
		await expect(
			Promise.resolve().then(() => tool("todo_complete").execute({ id: "61oops", done: true })),
		).rejects.toThrow()
		expect(todo.getItem(61)?.done).toBe(false)
	})

	it("normalizes nested arguments through the builtin execution path", async () => {
		const canonical = todo
		expect(await callBuiltinTool("todo_add", { title: "Prerequisite" })).toMatchObject({
			ok: true,
			data: { item: { id: 1 } },
		})
		expect(
			await callBuiltinTool("todo_add", {
				title: "Follow up",
				priority: " HIGH ",
				dependency_ids: '["1"]',
				due_at: '{"year":"2026","month":"10","day":"6"}',
				metadata: { id: "007", done: "False" },
			}),
		).toMatchObject({ ok: true, data: { item: { id: 2 } } })
		expect(canonical.getItem(2)).toMatchObject({
			priority: "high",
			dependencyIds: [1],
			dueAt: { year: 2026, month: 10, day: 6, timeZone: "Europe/Athens" },
			metadata: { id: "007", done: "False" },
		})
		await expect(callBuiltinTool("todo_complete", { id: "2", done: "yes" })).rejects.toThrow("blocked")
		await expect(
			callBuiltinTool("todo_change", {
				id: "2",
				due_at: { year: "2026", month: "2", day: "30", timeZone: "Europe/Athens" },
			}),
		).rejects.toThrow()
		expect(canonical.getItem(2)?.done).toBe(false)
	})

	it("retains explicit null and undefined patch reset semantics", async () => {
		const item = await todo.createItem({ title: "Reset", done: true, archived: true, priority: "high" })
		await tool("todo_change").execute({ id: item.id, priority: null, done: null, archived: null })
		expect(todo.getItem(item.id)).toMatchObject({ priority: "normal", done: false, archivedAt: null })
		await todo.updateItem(item.id, { dueAt: "2026-11-06", tags: ["health"], metadata: { secret: "keep" } })
		await todo.updateItem(item.id, { dueAt: undefined, tags: undefined, metadata: undefined })
		expect(todo.getItem(item.id)).toMatchObject({ dueAt: null, tags: [], metadata: {} })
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

	it("exposes continuation and keeps internal relationship fields out of model results", async () => {
		for (let i = 0; i < 3; i++) await todo.createItem({ title: `Page ${i}`, tags: ["match"] })
		const first = await tool("todo_query").execute({ query: "match", limit: 2 })
		if (typeof first === "string") throw new Error("Expected a structured todo result")
		const data = first.data as { items: { id: number }[]; next_cursor: string; warnings: string[] }
		expect(data.items.map((item) => item.id)).toEqual([1, 2])
		expect(data.next_cursor).toBeTypeOf("string")
		expect(data.items[0]).not.toHaveProperty("dependentIds")
		expect(data.items[0]).not.toHaveProperty("successorId")
		const second = await tool("todo_query").execute({ query: "match", limit: 2, cursor: data.next_cursor })
		expect(second).toMatchObject({ data: { items: [{ id: 3 }], next_cursor: null, warnings: [] } })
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

		await expect(
			Promise.resolve().then(() => tool("todo_change").execute({ id: 1, dependency_ids: [2] })),
		).rejects.toThrow("todo dependencies cannot contain cycles")
		await expect(
			Promise.resolve().then(() => tool("todo_change").execute({ id: 2, dependency_ids: [2] })),
		).rejects.toThrow("todo cannot depend on itself")
		await expect(
			Promise.resolve().then(() => tool("todo_add").execute({ title: "Ghost blocker", dependency_ids: [99] })),
		).rejects.toThrow("dependency todo 99 does not exist")

		const query = await tool("todo_query").execute({ query: "1" })
		expect(query).toMatchObject({
			ok: true,
			data: { items: [expect.objectContaining({ id: 2, dependency_ids: [1] })] },
		})

		await expect(Promise.resolve().then(() => tool("todo_complete").execute({ id: 2 }))).rejects.toThrow(
			"todo is blocked by incomplete dependencies: 1",
		)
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
		await expect(
			Promise.resolve().then(() => tool("todo_change").execute({ id: 2, dependency_ids: [1, 3] })),
		).rejects.toThrow("todo is blocked by incomplete dependencies: 1, 3")

		await tool("todo_remove").execute({ id: 1 })
		const unblocked = await tool("todo_show").execute({ id: 2 })
		expect(unblocked).toMatchObject({
			ok: true,
			data: { item: expect.objectContaining({ id: 2, dependency_ids: [] }) as unknown },
		})
	})

	it("rejects invalid priorities and due dates", async () => {
		// Validation throws synchronously from the (synchronous) tool handler; the registry
		// awaits at an async boundary so callers still see a rejection.
		await expect(
			Promise.resolve().then(() => tool("todo_add").execute({ title: "Bad priority", priority: "huge" })),
		).rejects.toThrow()
		await expect(
			Promise.resolve().then(() =>
				tool("todo_add").execute({
					title: "Bad date",
					due_at: { year: 2026, month: 2, day: 30, timeZone: "Europe/Athens" },
				}),
			),
		).rejects.toThrow()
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
	it("retains a local mutation result when its execution context is cancelled", async () => {
		const controller = new AbortController()
		const ctx = home.context({ signal: controller.signal })
		const { domainTransport } = await import("../core/domain-client")
		const send = domainTransport.async
		let accepted = false
		const spy = vi.spyOn(domainTransport, "async").mockImplementation(async (request, signal) => {
			const reply = await send<Record<string, unknown>>(request, signal)
			if (request.domain === "execution-host" && request.command === "invoke" && reply.result) {
				accepted = true
				controller.abort()
			}
			return reply
		})
		try {
			await tool("todo_add")
				.execute({ title: "Accepted local work" }, ctx)
				.then(
					(result) => expect(result).toMatchObject({ ok: true }),
					(error: unknown) => expect(error).toMatchObject({ name: "AbortError" }),
				)
			expect(accepted).toBe(true)
			spy.mockRestore()
			const result = await tool("todo_add").execute({ title: "Must not repeat" }, { ...ctx, signal: undefined })
			expect(result).toMatchObject({ ok: true, data: { item: { id: 1, title: "Accepted local work" } } })
			expect(todo.getItem(1)?.title).toBe("Accepted local work")
			expect(todo.getItem(2)).toBeNull()
		} finally {
			spy.mockRestore()
		}
	})
	it("does not admit a local mutation cancelled before dispatch", async () => {
		const controller = new AbortController()
		controller.abort()
		await expect(
			tool("todo_add").execute({ title: "Not admitted" }, { signal: controller.signal }),
		).rejects.toMatchObject({ name: "AbortError" })
		expect(todo.getItem(1)).toBeNull()
	})
})
