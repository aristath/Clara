import { describe, expect, it, vi } from "vitest"
import { calendarEntries as projectEntries, queryCalendarEntries } from "./entries"
import * as todoEngine from "$lib/server/todos/engine"
import type { EventItem, EventOccurrence } from "$lib/server/events/store"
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
	it("projects dated todos without turning them into mutable events", async () => {
		expect(await calendarEntries([event], [todo(), todo({ id: 10, dueAt: null })])).toEqual([
			{
				id: "todo:9",
				startEpochMs: Date.UTC(2026, 7, 25, 21),
				endEpochMs: Date.UTC(2026, 7, 26, 21),
				originalStartEpochMs: Date.UTC(2026, 7, 25, 21),
				endAt: { year: 2026, month: 8, day: 27, timeZone: "Europe/Athens" },
				kind: "todo",
				sourceId: 9,
				title: "Send the proposal",
				description: "Final PDF",
				allDay: true,
				at: { year: 2026, month: 8, day: 26, timeZone: "Europe/Athens" },
				duration: "PT0S",
				metadata: {},
				recurrence: null,
				recurring: false,
				done: false,
				blocked: false,
				priority: "high",
				tags: ["work"],
			},
			{
				id: "event:4",
				startEpochMs: Date.UTC(2026, 7, 27, 11, 30),
				endEpochMs: Date.UTC(2026, 7, 27, 12, 30),
				originalStartEpochMs: Date.UTC(2026, 7, 27, 11, 30),
				endAt: { ...event.at, hour: 15 },
				isException: false,
				kind: "event",
				sourceId: 4,
				title: "Dentist",
				description: "",
				allDay: false,
				at: event.at,
				seriesAt: event.at,
				duration: "PT1H",
				metadata: {},
				recurrence: null,
				recurring: false,
				done: false,
				blocked: false,
				priority: null,
				tags: [],
			},
		])
	})

	it("keeps completed and timed todos visible with their state", async () => {
		const [entry] = await calendarEntries(
			[],
			[todo({ done: true, dueAt: { year: 2026, month: 8, day: 26, hour: 9 } })],
		)
		expect(entry).toMatchObject({ kind: "todo", done: true, allDay: false, at: { hour: 9 } })
	})

	it("marks incomplete todos with open dependencies as blocked", async () => {
		const [entry] = await calendarEntries([], [todo({ dependencyIds: [10] }), todo({ id: 10, dueAt: null })])
		expect(entry).toMatchObject({ kind: "todo", done: false, blocked: true })
	})

	it("matches dated todos in one request while retaining hidden dependencies for blocking", async () => {
		const matching = todo({ metadata: { note: "Ελιές\u2028basil" }, dependencyIds: [10] })
		const dependency = todo({ id: 10, title: "Unrelated dependency", dueAt: null })
		const other = todo({ id: 11, title: "Unrelated dated task" })
		const query = vi.spyOn(todoEngine, "todoQuery")
		try {
			const result = await queryCalendarEntries([], [matching, dependency, other], {
				query: "ΕΛΙΈΣ basil",
				from: 0,
				to: 8_640_000_000_000_000,
				anchorOnly: true,
			})
			expect(result.entries).toMatchObject([{ id: "todo:9", blocked: true }])
			expect(query).toHaveBeenCalledTimes(1)
			expect(query).toHaveBeenCalledWith(expect.objectContaining({ op: "matchesMany", items: [matching, other] }))
		} finally {
			query.mockRestore()
		}
	})

	it("does not contact the todo engine when there are no dated todos to search", async () => {
		const query = vi.spyOn(todoEngine, "todoQuery")
		try {
			const result = await queryCalendarEntries([], [todo({ dueAt: null })], {
				query: "proposal",
				from: 0,
				to: 8_640_000_000_000_000,
				anchorOnly: true,
			})
			expect(result.entries).toEqual([])
			expect(query).not.toHaveBeenCalled()
		} finally {
			query.mockRestore()
		}
	})

	it("gives recurring occurrences stable identities while retaining the editable series id", async () => {
		const occurrence: EventOccurrence = {
			endAt: { ...event.at, day: 28, hour: 15, minute: 30 },
			itemId: event.id,
			title: event.title,
			description: event.description,
			allDay: event.allDay,
			at: { ...event.at, day: 28 },
			seriesAt: event.at,
			duration: event.duration,
			metadata: event.metadata,
			recurrence: { "@type": "RecurrenceRule", frequency: "daily" },
			recurring: true,
			originalStartEpochMs: Date.UTC(2026, 7, 28, 11, 30),
			startEpochMs: Date.UTC(2026, 7, 28, 11, 30),
			endEpochMs: Date.UTC(2026, 7, 28, 12, 30),
		}
		const [entry] = await calendarEntries([occurrence], [])
		expect(entry).toMatchObject({
			id: `event:4:${occurrence.originalStartEpochMs}`,
			sourceId: 4,
			recurring: true,
			at: { day: 28 },
			seriesAt: { day: 27 },
		})
	})

	it("keeps two original occurrences moved to the same instant separately addressable", async () => {
		const start = Date.UTC(2026, 7, 28, 11, 30)
		const occurrence: EventOccurrence = {
			itemId: 4,
			title: "Moved",
			description: "",
			allDay: false,
			at: event.at,
			seriesAt: event.at,
			duration: "PT1H",
			metadata: {},
			recurrence: null,
			recurring: true,
			isException: true,
			startEpochMs: start,
			endEpochMs: start + 3600000,
			endAt: event.at,
			originalStartEpochMs: start - 86400000,
		}
		const rows = await calendarEntries([occurrence, { ...occurrence, originalStartEpochMs: start - 172800000 }], [])
		expect(new Set(rows.map((row) => row.id)).size).toBe(2)
		expect(rows.map((row) => row.originalStartEpochMs)).toEqual([start - 86400000, start - 172800000])
	})

	it("includes both event and todo instants at the inclusive upper bound", async () => {
		const at = { year: 2026, month: 8, day: 26, hour: 9, timeZone: "UTC" }
		const start = Date.UTC(2026, 7, 26, 9)
		const entries = await calendarEntries([{ ...event, at, duration: "PT0S" }], [todo({ dueAt: at })], {
			fromMs: start - 1,
			toMs: start,
		})
		expect(entries.map((row) => row.kind)).toEqual(["event", "todo"])
	})

	it("filters dated todos to the requested occurrence window", async () => {
		const entries = await calendarEntries([], [todo(), todo({ id: 10, dueAt: { year: 2030, month: 1, day: 1 } })], {
			fromMs: Date.UTC(2026, 7, 1),
			toMs: Date.UTC(2026, 8, 1),
		})
		expect(entries.map((entry) => entry.id)).toEqual(["todo:9"])
	})
})

async function calendarEntries(
	events: (EventItem | EventOccurrence)[],
	todos: TodoItem[],
	range?: { fromMs: number; toMs: number },
) {
	if (events.some((row) => "itemId" in row)) return projectEntries(events as EventOccurrence[], todos)
	return (
		await queryCalendarEntries(events as EventItem[], todos, {
			from: range?.fromMs ?? 0,
			to: range?.toMs ?? 8_640_000_000_000_000,
			anchorOnly: !range,
		})
	).entries
}
