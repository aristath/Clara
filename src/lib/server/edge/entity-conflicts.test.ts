import { afterAll, beforeAll, describe, expect, it, vi } from "vitest"

const testPaths = vi.hoisted(() => ({ root: `/tmp/clara-entity-conflicts-${process.pid}` }))

vi.mock("$lib/server/core/paths", () => ({
	CLARA_DIR: testPaths.root,
	SHARED_DIR: `${testPaths.root}/shared`,
	USERS_DIR: `${testPaths.root}/users`,
	CLARA_SCOPE_ID: "clara",
	GLOBAL_PLAYBOOK_USER_ID: "clara",
	SHARED_MEMORY_USER_ID: "clara",
	PLAYBOOKS_DIR: testPaths.root + "/playbooks",
}))

import { rmSync } from "node:fs"
import { dispatchPipeWrite } from "./bridge"
import { createTodoStore, __setTodoHandleForTests, type TodoHandle } from "$lib/server/todos/store"
import { createEventStore, __setEventHandleForTests, type EventHandle } from "$lib/server/events/store"
import { getUserStateHandle } from "$lib/server/core/user-db"

const USER = "entity-conflict-user"
let todos: TodoHandle
let events: EventHandle

beforeAll(() => {
	todos = createTodoStore(":memory:")
	events = createEventStore(":memory:")
	__setTodoHandleForTests(todos)
	__setEventHandleForTests(events)
})

afterAll(() => {
	__setTodoHandleForTests(null)
	__setEventHandleForTests(null)
	todos.close()
	events.close()
	getUserStateHandle(USER).db.close()
	rmSync(testPaths.root, { recursive: true, force: true })
})

describe("field-level Android entity conflict protection", () => {
	it("merges a todo edit when Core changed only an unrelated field", async () => {
		const item = todos.createItem({ title: "Original", description: "Phone base" })
		todos.updateItem(item.id, { description: "Changed on Core" })

		const result = await dispatchPipeWrite(
			USER,
			"todo.update",
			{ id: item.id, title: "Changed on phone", ifMatch: { title: "Original" } },
			"todo-unrelated-merge-0001",
		)

		expect(result).toEqual({ ok: true, ref: { id: item.id } })
		expect(todos.getItem(item.id)).toMatchObject({ title: "Changed on phone", description: "Changed on Core" })
	})

	it("preserves both sides when Core changed the same todo field", async () => {
		const item = todos.createItem({ title: "Phone base" })
		todos.updateItem(item.id, { title: "Changed on Core" })

		const result = await dispatchPipeWrite(
			USER,
			"todo.update",
			{ id: item.id, title: "Changed on phone", ifMatch: { title: "Phone base" } },
			"todo-same-field-conflict-0001",
		)

		expect(result).toEqual({ ok: false, error: "todo_conflict" })
		expect(todos.getItem(item.id)?.title).toBe("Changed on Core")
	})

	it("accepts causally ordered offline edits whose bases include the preceding projection", async () => {
		const item = todos.createItem({ title: "A" })

		expect(
			await dispatchPipeWrite(
				USER,
				"todo.update",
				{ id: item.id, title: "B", ifMatch: { title: "A" } },
				"todo-causal-update-000001",
			),
		).toEqual({ ok: true, ref: { id: item.id } })
		expect(
			await dispatchPipeWrite(
				USER,
				"todo.update",
				{ id: item.id, title: "C", ifMatch: { title: "B" } },
				"todo-causal-update-000002",
			),
		).toEqual({ ok: true, ref: { id: item.id } })
		expect(todos.getItem(item.id)?.title).toBe("C")
	})

	it("blocks a destructive todo delete after any concurrent content change", async () => {
		const item = todos.createItem({ title: "Keep me", tags: ["work"] })
		todos.updateItem(item.id, { tags: ["work", "urgent"] })

		const result = await dispatchPipeWrite(
			USER,
			"todo.delete",
			{
				id: item.id,
				ifMatch: {
					title: "Keep me",
					description: "",
					done: false,
					priority: "normal",
					tags: ["work"],
					dependencyIds: [],
					dueAt: null,
					metadata: {},
					sortOrder: item.sortOrder,
					archived: false,
					recurrence: null,
				},
			},
			"todo-delete-conflict-0001",
		)

		expect(result).toEqual({ ok: false, error: "todo_conflict" })
		expect(todos.getItem(item.id)).not.toBeNull()
	})

	it("protects event fields with the same merge boundary", async () => {
		const item = events.createItem({
			title: "Original",
			description: "Phone base",
			at: { year: 2026, month: 8, day: 29, hour: 10, timeZone: "Europe/Athens" },
		})
		events.updateItem(item.id, { title: "Changed on Core" })

		const conflict = await dispatchPipeWrite(
			USER,
			"event.update",
			{ id: item.id, title: "Changed on phone", ifMatch: { title: "Original" } },
			"event-same-field-conflict-1",
		)
		const merge = await dispatchPipeWrite(
			USER,
			"event.update",
			{ id: item.id, description: "Changed on phone", ifMatch: { description: "Phone base" } },
			"event-unrelated-merge-0001",
		)

		expect(conflict).toEqual({ ok: false, error: "event_conflict" })
		expect(merge).toEqual({ ok: true, ref: { id: item.id } })
		expect(events.getItem(item.id)).toMatchObject({ title: "Changed on Core", description: "Changed on phone" })
	})
})
