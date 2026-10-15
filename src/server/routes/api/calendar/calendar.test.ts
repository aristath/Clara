import { writeFileSync } from "node:fs"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { __setEventHandleForTests, createEventStore, type EventHandle } from "$lib/server/events/store"
import { __setTodoHandleForTests, createTodoStore, type TodoHandle } from "$lib/server/todos/store"
import { GET } from "./route"

let events: EventHandle
let todos: TodoHandle

beforeEach(() => {
	events = createEventStore(":memory:")
	todos = createTodoStore(":memory:")
	__setEventHandleForTests(events)
	__setTodoHandleForTests(todos)
})

afterEach(() => {
	__setEventHandleForTests(null)
	__setTodoHandleForTests(null)
	events.close()
	todos.close()
})

function request(url: string) {
	return { url: new URL(url) } as unknown as Parameters<typeof GET>[0]
}

describe("calendar route", () => {
	it("returns concrete recurring occurrences and only todos inside the requested window", async () => {
		events.createItem({
			title: "Standup",
			at: { year: 2026, month: 8, day: 27, hour: 9, timeZone: "UTC" },
			recurrence: { "@type": "RecurrenceRule", frequency: "daily", count: 3 },
		})
		todos.createItem({ title: "In range", dueAt: { year: 2026, month: 8, day: 28 } })
		todos.createItem({ title: "Outside", dueAt: { year: 2027, month: 1, day: 1 } })
		const from = Date.UTC(2026, 7, 27)
		const to = Date.UTC(2026, 7, 30)

		const response = GET(request(`http://test/api/calendar?from=${from}&to=${to}`))
		const body = (await response.json()) as { entries: { id: string; title: string; recurring: boolean }[] }

		expect(body.entries.map((entry) => entry.title)).toEqual(["Standup", "In range", "Standup", "Standup"])
		expect(body.entries.filter((entry) => entry.title === "Standup").map((entry) => entry.id)).toEqual([
			"event:1:2026-8-27-9-0-0-UTC",
			"event:1:2026-8-28-9-0-0-UTC",
			"event:1:2026-8-29-9-0-0-UTC",
		])
		expect(body.entries.every((entry) => entry.title !== "Outside")).toBe(true)
	})

	it("serves healthy entries with warnings when one event is unreadable", async () => {
		const a = events.createItem({ title: "Damaged", at: { year: 2026, month: 10, day: 15 } })
		events.createItem({ title: "Healthy", at: { year: 2026, month: 10, day: 15 } })
		for (const suffix of ["", ".bak"])
			writeFileSync(join(events.files.root, `items/0000/${a.id}.json` + suffix), "broken")
		events.files.records.clear()
		const result = (await GET(request("http://test/api/calendar")).json()) as {
			entries: { title: string }[]
			warnings: string[]
		}
		expect(result.entries.map((item) => item.title)).toEqual(["Healthy"])
		expect(result.warnings.length).toBeGreaterThan(0)
	})
	it("rejects partial, reversed, and excessive ranges", () => {
		expect(() => GET(request("http://test/api/calendar?from=1"))).toThrow()
		expect(() => GET(request("http://test/api/calendar?from=2&to=1"))).toThrow()
		expect(() => GET(request(`http://test/api/calendar?from=0&to=${6 * 366 * 24 * 60 * 60 * 1_000}`))).toThrow()
	})
})
