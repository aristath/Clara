import { describe, expect, it } from "vitest"
import { createCalendarDb } from "./store"

describe("calendar store", () => {
	it("stores items in the minimal calendar schema", () => {
		const calendar = createCalendarDb(":memory:")
		try {
			const item = calendar.createItem({
				title: "John's birthday",
				description: "Turning 40 this year",
				allDay: true,
				metadata: { birth_year: 1986 },
				startTime: new Date(2026, 4, 24).getTime(),
				recurrence: "FREQ=YEARLY",
			})

			expect(item).toMatchObject({
				id: 1,
				title: "John's birthday",
				description: "Turning 40 this year",
				allDay: true,
				metadata: { birth_year: 1986 },
				recurrence: "FREQ=YEARLY",
			})
		} finally {
			calendar.db.close()
		}
	})

	it("expands recurring occurrences across a requested range", () => {
		const calendar = createCalendarDb(":memory:")
		try {
			const start = new Date(2026, 4, 28, 9, 0, 0).getTime()
			calendar.createItem({
				title: "Take medication",
				startTime: start,
				recurrence: "FREQ=DAILY;INTERVAL=2",
			})

			const occurrences = calendar.listOccurrences({
				fromTime: new Date(2026, 4, 28).getTime(),
				toTime: new Date(2026, 5, 4).getTime(),
			})

			expect(occurrences.map((occurrence) => occurrence.startTime)).toEqual([
				new Date(2026, 4, 28, 9, 0, 0).getTime(),
				new Date(2026, 4, 30, 9, 0, 0).getTime(),
				new Date(2026, 5, 1, 9, 0, 0).getTime(),
				new Date(2026, 5, 3, 9, 0, 0).getTime(),
			])
		} finally {
			calendar.db.close()
		}
	})

	it("updates and deletes calendar items", () => {
		const calendar = createCalendarDb(":memory:")
		try {
			const item = calendar.createItem({
				title: "Appointment",
				startTime: new Date(2026, 4, 28, 10, 0, 0).getTime(),
				endTime: new Date(2026, 4, 28, 11, 0, 0).getTime(),
			})

			const updated = calendar.updateItem(item.id, {
				title: "Moved appointment",
				endTime: null,
				recurrence: "FREQ=WEEKLY;COUNT=2",
			})
			expect(updated).toMatchObject({
				id: item.id,
				title: "Moved appointment",
				endTime: null,
				recurrence: "FREQ=WEEKLY;COUNT=2",
			})

			expect(calendar.deleteItem(item.id)).toBe(true)
			expect(calendar.getItem(item.id)).toBeNull()
		} finally {
			calendar.db.close()
		}
	})
})
