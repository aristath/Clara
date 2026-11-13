import { testTodoStore } from "$lib/server/todos/test-support"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { __setTodoHandleForTests, type TodoHandle } from "$lib/server/todos/store"
import type { TodoItem } from "../../../../../apps/clara-ui/src/browser/index.js"
import { todoGET as GET, todoPOST as POST, todoPATCH as PATCH } from "../../../test-agenda-api"

let todos: TodoHandle
beforeEach(() => {
	todos = testTodoStore()
	__setTodoHandleForTests(todos)
})
afterEach(() => {
	__setTodoHandleForTests(null)
})
const request = async (query: string) =>
	(
		await GET({
			url: new URL(`http://test/api/todos?${query}`),
			request: new Request("http://test/api/todos"),
		} as Parameters<typeof GET>[0])
	).json() as Promise<{
		todos: TodoItem[]
		related: TodoItem[]
		nextCursor: string | null
	}>

describe("todo HTTP listing", () => {
	it("pages without truncation or changing filter/order semantics", async () => {
		for (let i = 0; i < 4; i++) await todos.createItem({ title: `Task ${i}`, sortOrder: 4 - i, tags: ["find"] })
		const first = await request("limit=2&q=find&done=false")
		expect(first.todos.map((item) => item.id)).toEqual([4, 3])
		expect(first.nextCursor).toBeTruthy()
		const second = await request(`limit=2&q=find&done=false&cursor=${encodeURIComponent(first.nextCursor!)}`)
		expect(second.todos.map((item) => item.id)).toEqual([2, 1])
		expect(second.nextCursor).toBeNull()
	})

	it("returns only requested archive/search matches and includes direct dependencies separately", async () => {
		const archived = await todos.createItem({ title: "Old dependency", archived: true, done: true })
		await todos.createItem({ title: "Active", dependencyIds: [archived.id] })
		const active = await request("related=1")
		expect(active.todos.map((item) => item.title)).toEqual(["Active"])
		expect(active.related.map((item) => item.id)).toEqual([archived.id])
		expect((await request("archived=true&display_q=Old%20dependency")).todos.map((item) => item.id)).toEqual([
			archived.id,
		])
		expect((await request("archived=true&display_q=Old%20missing")).todos).toEqual([])
	})
})

describe("todo HTTP numeric inputs", () => {
	it.each(["banana", "NaN", "Infinity", "-Infinity", "1e400"])(
		"rejects invalid limit %s rather than using the default",
		async (limit) => {
			await expect(request(`limit=${limit}`)).rejects.toMatchObject({
				status: 400,
				message: "limit must be between 1 and 500",
			})
		},
	)
	it.each(["1e400", "-1e400"])(
		"rejects non-finite sort order %s without creating or changing tasks",
		async (order) => {
			const body = `{"title":"Invalid","sortOrder":${order}}`
			await expect(
				POST({ request: new Request("http://test/api/todos", { method: "POST", body }) } as Parameters<
					typeof POST
				>[0]),
			).rejects.toMatchObject({ status: 400, message: "sortOrder must be finite" })
			expect(todos.queryItems()).toEqual([])
			expect(todos.outbox.pending()).toEqual([])
			const item = await todos.createItem({ title: "Original", sortOrder: 7 })
			await expect(
				PATCH({
					params: { id: String(item.id) },
					request: new Request("http://test/api/todos/1", { method: "PATCH", body }),
				} as unknown as Parameters<typeof PATCH>[0]),
			).rejects.toMatchObject({ status: 400, message: "sortOrder must be finite" })
			expect(todos.getItem(item.id)).toEqual(item)
			expect(todos.outbox.pending()).toHaveLength(1)
		},
	)
	it("retains not-found handling for an invalid sort order on a missing task", async () => {
		await expect(
			PATCH({
				params: { id: "999" },
				request: new Request("http://test/api/todos/999", { method: "PATCH", body: '{"sortOrder":1e400}' }),
			} as unknown as Parameters<typeof PATCH>[0]),
		).rejects.toMatchObject({ status: 404, message: "todo not found" })
	})
})
