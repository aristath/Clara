import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { queryStoredCalendarEntries } from "./entries"
import { __setEventHandleForTests, createEventStore, type EventHandle } from "../events/store"
import { __setTodoHandleForTests, createTodoStore, type TodoHandle } from "../todos/store"

let events: EventHandle
let todos: TodoHandle
let todoRoot: string
beforeEach(() => {
	events = createEventStore(":memory:")
	todoRoot = mkdtempSync(join(tmpdir(), "agenda-integration-"))
	todos = createTodoStore(todoRoot)
	__setEventHandleForTests(events)
	__setTodoHandleForTests(todos)
})
afterEach(() => {
	__setEventHandleForTests(null)
	__setTodoHandleForTests(null)
	events.close()
	rmSync(todoRoot, { recursive: true, force: true })
})
const range = { from: "2026-08-01", to: "2026-08-31" }

describe("stored calendar entries", () => {
	it("projects dated todos with their state without creating event records", async () => {
		const event = await events.createItem({ title: "Dentist", at: "2026-08-27 14:30", duration: "PT1H" })
		const due = await todos.createItem({
			title: "Send proposal",
			dueAt: "2026-08-26",
			priority: "high",
			tags: ["work"],
		})
		await todos.createItem({ title: "Undated" })
		const result = await queryStoredCalendarEntries(range)
		expect(result.entries).toMatchObject([
			{
				id: `todo:${due.id}`,
				kind: "todo",
				allDay: true,
				done: false,
				blocked: false,
				priority: "high",
				tags: ["work"],
				at: { day: 26 },
				endAt: { day: 27 },
			},
			{
				id: `event:${event.id}`,
				kind: "event",
				sourceId: event.id,
				allDay: false,
				duration: "PT1H",
				seriesAt: { day: 27 },
				isException: false,
			},
		])
		expect(result.entries[0]).not.toHaveProperty("seriesAt")
		expect(events.queryItems({})).toHaveLength(1)
	})
	it("keeps completed timed todos visible", async () => {
		await todos.createItem({ title: "Completed", dueAt: "2026-08-26 09:00", done: true })
		const result = await queryStoredCalendarEntries(range)
		expect(result.entries).toMatchObject([
			{ kind: "todo", done: true, blocked: false, allDay: false, at: { hour: 9 } },
		])
	})
	it("filters both sources while retaining hidden dependencies for blocking", async () => {
		const dependency = await todos.createItem({ title: "Unrelated dependency" })
		const matching = await todos.createItem({
			title: "Proposal",
			metadata: { note: "Ελιές\u2028basil" },
			dueAt: "2026-08-26",
			dependencyIds: [dependency.id],
		})
		await todos.createItem({ title: "Other dated task", dueAt: "2026-08-26" })
		await events.createItem({ title: "Unrelated event", at: "2026-08-26" })
		const result = await queryStoredCalendarEntries({ ...range, query: "ΕΛΙΈΣ basil" })
		expect(result.entries).toMatchObject([{ id: `todo:${matching.id}`, blocked: true }])
		expect(result.entries).toHaveLength(1)
	})
	it("uses one ordered stream with an inclusive upper bound for both sources", async () => {
		const at = "2026-08-26T09:00:00Z"
		await events.createItem({ title: "Event", at, duration: "PT0S" })
		await todos.createItem({ title: "Todo", dueAt: at })
		await todos.createItem({ title: "Outside", dueAt: "2030-01-01" })
		const start = Date.UTC(2026, 7, 26, 9)
		const result = await queryStoredCalendarEntries({ from: start - 1, to: start })
		expect(result.entries.map((row) => row.kind)).toEqual(["event", "todo"])
	})
	it("keeps moved occurrences separately addressable and retains their editable series", async () => {
		const first = Date.UTC(2026, 7, 28, 9),
			second = Date.UTC(2026, 7, 29, 9)
		const event = await events.createItem({
			title: "Series",
			at: "2026-08-27T09:00:00Z",
			recurrence: { frequency: "daily", count: 3 },
			exceptions: [first, second].map((originalStart) => ({
				originalStart,
				replacement: { title: "Moved", at: "2026-08-30T09:00:00Z" },
			})),
		})
		const result = await queryStoredCalendarEntries({ from: "2026-08-30", to: "2026-08-30" })
		expect(result.entries.map((row) => row.id)).toEqual([
			`event:${event.id}:${first}`,
			`event:${event.id}:${second}`,
		])
		expect(result.entries).toMatchObject([
			{ sourceId: event.id, isException: true, seriesAt: { day: 27 } },
			{ sourceId: event.id, isException: true },
		])
		expect(events.getItem(event.id)?.title).toBe("Series")
	})
})
