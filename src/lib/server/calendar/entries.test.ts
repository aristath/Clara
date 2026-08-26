import { describe, expect, it } from "vitest"
import { calendarEntries } from "./entries"
import type { EventItem } from "$lib/server/events/store"
import type { TodoItem } from "$lib/server/todos/store"

const event: EventItem = {
	id: 4,
	title: "Dentist",
	description: "",
	allDay: false,
	at: { year: 2026, month: 8, day: 27, hour: 14, minute: 30, timeZone: "Europe/Athens" },
	duration: "PT1H",
	metadata: {},
	recurrence: null,
}

function todo(overrides: Partial<TodoItem> = {}): TodoItem {
	return {
		id: 9,
		title: "Send the proposal",
		description: "Final PDF",
		done: false,
		priority: "high",
		tags: ["work"],
		dependencyIds: [],
		dueAt: { year: 2026, month: 8, day: 26 },
		metadata: {},
		sortOrder: 0,
		createdAt: 1,
		updatedAt: 1,
		completedAt: null,
		archivedAt: null,
		recurrence: null,
		recurrenceSeriesId: null,
		recurrenceParentId: null,
		recurrenceIndex: 0,
		...overrides,
	}
}

describe("calendarEntries", () => {
	it("projects dated todos without turning them into mutable events", () => {
		expect(calendarEntries([event], [todo(), todo({ id: 10, dueAt: null })])).toEqual([
			{
				id: "todo:9",
				kind: "todo",
				sourceId: 9,
				title: "Send the proposal",
				description: "Final PDF",
				allDay: true,
				at: { year: 2026, month: 8, day: 26 },
				duration: "PT0S",
				metadata: {},
				recurrence: null,
				done: false,
				blocked: false,
				priority: "high",
				tags: ["work"],
			},
			{
				id: "event:4",
				kind: "event",
				sourceId: 4,
				title: "Dentist",
				description: "",
				allDay: false,
				at: event.at,
				duration: "PT1H",
				metadata: {},
				recurrence: null,
				done: false,
				blocked: false,
				priority: null,
				tags: [],
			},
		])
	})

	it("keeps completed and timed todos visible with their state", () => {
		const [entry] = calendarEntries([], [todo({ done: true, dueAt: { year: 2026, month: 8, day: 26, hour: 9 } })])
		expect(entry).toMatchObject({ kind: "todo", done: true, allDay: false, at: { hour: 9 } })
	})

	it("marks incomplete todos with open dependencies as blocked", () => {
		const [entry] = calendarEntries([], [todo({ dependencyIds: [10] }), todo({ id: 10, dueAt: null })])
		expect(entry).toMatchObject({ kind: "todo", done: false, blocked: true })
	})
})
