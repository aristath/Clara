import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { __setCalendarHandleForTests, createCalendarDb, type CalendarHandle } from "../calendar/store"
import { calendarTools } from "./calendar"

let calendar: CalendarHandle

function tool(name: string) {
	const found = calendarTools.find((entry) => entry.name === name)
	if (!found) throw new Error(`${name} tool missing`)
	return found
}

describe("calendar tools", () => {
	beforeEach(() => {
		calendar = createCalendarDb(":memory:")
		__setCalendarHandleForTests(calendar)
	})

	afterEach(() => {
		__setCalendarHandleForTests(null)
		calendar.db.close()
	})

	it("adds and queries recurring calendar occurrences", async () => {
		const startTime = new Date(2026, 4, 28, 9, 0, 0).getTime()
		const created = await tool("calendar_item_add").execute({
			title: "Take medication",
			start_time: startTime,
			recurrence: "FREQ=DAILY;INTERVAL=2",
			metadata: { medication: "demo" },
		})

		expect(created).toMatchObject({
			ok: true,
			data: {
				item: expect.objectContaining({
					id: 1,
					title: "Take medication",
					recurrence: "FREQ=DAILY;INTERVAL=2",
				}),
			},
		})

		const listed = await tool("calendar_query").execute({
			from_time: new Date(2026, 4, 28).getTime(),
			to_time: new Date(2026, 5, 1, 23, 59, 59).getTime(),
		})

		expect(listed).toMatchObject({
			ok: true,
			data: {
				occurrences: [
					expect.objectContaining({ item_id: 1, title: "Take medication", recurring: true }),
					expect.objectContaining({ item_id: 1, title: "Take medication", recurring: true }),
					expect.objectContaining({ item_id: 1, title: "Take medication", recurring: true }),
				],
			},
		})
	})

	it("queries calendar items by text without requiring a date range", async () => {
		await tool("calendar_item_add").execute({
			title: "John's birthday",
			description: "Turns 40 this year",
			all_day: true,
			start_time: new Date(2026, 4, 24).getTime(),
			recurrence: "FREQ=YEARLY",
			metadata: { person: "John", birth_year: 1986 },
		})

		const result = await tool("calendar_query").execute({ query: "John birthday" })

		expect(result).toMatchObject({
			ok: true,
			data: {
				items: [
					expect.objectContaining({
						id: 1,
						title: "John's birthday",
						metadata: { person: "John", birth_year: 1986 },
					}),
				],
				occurrences: [],
			},
		})
	})

	it("shows, changes, and removes calendar items", async () => {
		await tool("calendar_item_add").execute({
			title: "Appointment",
			start_time: new Date(2026, 4, 28, 10, 0, 0).getTime(),
		})

		const shown = await tool("calendar_item_show").execute({ id: 1 })
		expect(shown).toMatchObject({
			ok: true,
			data: {
				item: expect.objectContaining({
					id: 1,
					title: "Appointment",
				}),
			},
		})

		const updated = await tool("calendar_item_change").execute({
			id: 1,
			title: "Moved appointment",
			description: "Bring papers",
		})
		expect(updated).toMatchObject({
			ok: true,
			data: {
				item: expect.objectContaining({
					id: 1,
					title: "Moved appointment",
					description: "Bring papers",
				}),
			},
		})

		const deleted = await tool("calendar_item_remove").execute({ id: 1 })
		expect(deleted).toMatchObject({ ok: true, data: { id: 1, deleted: true } })
	})
})
