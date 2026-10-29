import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { __setTodoHandleForTests, createTodoStore, type TodoHandle } from "$lib/server/todos/store"
import type { TodoItem } from "@clara/shared"
import { GET } from "./route"

let todos: TodoHandle
beforeEach(() => {
	todos = createTodoStore(":memory:")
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
