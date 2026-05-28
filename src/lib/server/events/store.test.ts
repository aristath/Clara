import { describe, expect, it } from "vitest"
import { createEventDb } from "./store"

describe("event store", () => {
	it("stores items in the minimal event schema", () => {
		const event = createEventDb(":memory:")
		try {
			const item = event.createItem({
				title: "John's birthday",
				description: "Turning 40 this year",
				allDay: true,
				metadata: { birth_year: 1986 },
				at: { month: 5, day: 24 },
				recurrence: { "@type": "RecurrenceRule", frequency: "yearly" },
			})

			expect(item).toMatchObject({
				id: 1,
				title: "John's birthday",
				description: "Turning 40 this year",
				allDay: true,
				metadata: { birth_year: 1986 },
				at: { month: 5, day: 24 },
				until: null,
				recurrence: { "@type": "RecurrenceRule", frequency: "yearly" },
			})

			const row = event.db.prepare("SELECT metadata, at, until, recurrence FROM event_items WHERE id = 1").get() as {
				metadata: string
				at: string
				until: string | null
				recurrence: string
			}
			expect(JSON.parse(row.metadata)).toEqual({ birth_year: 1986 })
			expect(JSON.parse(row.at)).toEqual({ month: 5, day: 24 })
			expect(row.until).toBeNull()
			expect(JSON.parse(row.recurrence)).toEqual({ "@type": "RecurrenceRule", frequency: "yearly" })
		} finally {
			event.db.close()
		}
	})

	it("expands daily interval occurrences across a requested range", () => {
		const event = createEventDb(":memory:")
		try {
			event.createItem({
				title: "Take medication",
				at: { year: 2026, month: 5, day: 28, hour: 9, minute: 0 },
				recurrence: { "@type": "RecurrenceRule", frequency: "daily", interval: 2 },
			})

			const occurrences = event.listOccurrences({
				from: { year: 2026, month: 5, day: 28 },
				to: { year: 2026, month: 6, day: 4 },
			})

			expect(occurrences.map((occurrence) => occurrence.at)).toEqual([
				{ year: 2026, month: 5, day: 28, hour: 9, minute: 0 },
				{ year: 2026, month: 5, day: 30, hour: 9, minute: 0 },
				{ year: 2026, month: 6, day: 1, hour: 9, minute: 0 },
				{ year: 2026, month: 6, day: 3, hour: 9, minute: 0 },
			])
		} finally {
			event.db.close()
		}
	})

	it("expands yearly partial-date occurrences", () => {
		const event = createEventDb(":memory:")
		try {
			event.createItem({
				title: "John's birthday",
				allDay: true,
				at: { month: 5, day: 24 },
				recurrence: { "@type": "RecurrenceRule", frequency: "yearly" },
			})

			const occurrences = event.listOccurrences({
				from: { year: 2026, month: 5, day: 1 },
				to: { year: 2026, month: 5, day: 31 },
			})

			expect(occurrences).toMatchObject([
				{
					itemId: 1,
					title: "John's birthday",
					at: { year: 2026, month: 5, day: 24 },
					recurring: true,
				},
			])
		} finally {
			event.db.close()
		}
	})

	it("expands nth weekday monthly occurrences", () => {
		const event = createEventDb(":memory:")
		try {
			event.createItem({
				title: "Second Wednesday",
				at: { year: 2026, month: 1, day: 1, hour: 9, minute: 0 },
				recurrence: {
					"@type": "RecurrenceRule",
					frequency: "monthly",
					byDay: [{ "@type": "NDay", day: "we", nthOfPeriod: 2 }],
				},
			})

			const occurrences = event.listOccurrences({
				from: { year: 2026, month: 5, day: 1 },
				to: { year: 2026, month: 5, day: 31 },
			})

			expect(occurrences.map((occurrence) => occurrence.at)).toEqual([
				{ year: 2026, month: 5, day: 13, hour: 9, minute: 0 },
			])
		} finally {
			event.db.close()
		}
	})

	it("supports JSCalendar byMonth strings", () => {
		const event = createEventDb(":memory:")
		try {
			event.createItem({
				title: "Quarterly check",
				at: { year: 2026, month: 1, day: 5, hour: 10 },
				recurrence: {
					"@type": "RecurrenceRule",
					frequency: "yearly",
					byMonth: ["1", "4", "7", "10"],
					byMonthDay: [5],
				},
			})

			const occurrences = event.listOccurrences({
				from: { year: 2026, month: 4, day: 1 },
				to: { year: 2026, month: 7, day: 31 },
			})

			expect(occurrences.map((occurrence) => occurrence.at)).toEqual([
				{ year: 2026, month: 4, day: 5, hour: 10 },
				{ year: 2026, month: 7, day: 5, hour: 10 },
			])
		} finally {
			event.db.close()
		}
	})

	it("rejects invalid date parts before storing", () => {
		const event = createEventDb(":memory:")
		try {
			expect(() => event.createItem({
				title: "Impossible",
				at: { year: 2026, month: 99, day: 1 },
			})).toThrow("at.month")

			expect(() => event.createItem({
				title: "Impossible",
				at: { year: 2026, month: 2, day: 29 },
			})).toThrow("at has invalid date parts")

			expect(() => event.createItem({
				title: "Backwards",
				at: { year: 2026, month: 5, day: 28, hour: 10 },
				until: { hour: 9 },
			})).toThrow("until must be greater than or equal to at")
		} finally {
			event.db.close()
		}
	})

	it("rejects recurrence rules with unstable partial anchors", () => {
		const event = createEventDb(":memory:")
		try {
			expect(() => event.createItem({
				title: "Every other birthday",
				at: { month: 5, day: 24 },
				recurrence: { "@type": "RecurrenceRule", frequency: "yearly", interval: 2 },
			})).toThrow("recurrence requires at.year")

			expect(() => event.createItem({
				title: "Partial monthly",
				at: { day: 24 },
				recurrence: { "@type": "RecurrenceRule", frequency: "monthly" },
			})).toThrow("recurrence requires at.year")
		} finally {
			event.db.close()
		}
	})

	it("rejects non-standard or empty recurrence arrays", () => {
		const event = createEventDb(":memory:")
		try {
			expect(() => event.createItem({
				title: "Bad byMonth",
				at: { year: 2026, month: 1, day: 5 },
				recurrence: { "@type": "RecurrenceRule", frequency: "yearly", byMonth: [1] },
			})).toThrow("recurrence.byMonth")

			expect(() => event.createItem({
				title: "Empty byDay",
				at: { year: 2026, month: 1, day: 5 },
				recurrence: { "@type": "RecurrenceRule", frequency: "monthly", byDay: [] },
			})).toThrow("recurrence.byDay")

			expect(() => event.createItem({
				title: "Count and until",
				at: { year: 2026, month: 1, day: 5 },
				recurrence: { "@type": "RecurrenceRule", frequency: "monthly", count: 2, until: "2026-12-31T00:00" },
			})).toThrow("count and until")
		} finally {
			event.db.close()
		}
	})

	it("queries non-ASCII text", () => {
		const event = createEventDb(":memory:")
		try {
			event.createItem({
				title: "Ημικρανία",
				description: "Πονοκέφαλος το βράδυ",
				at: { year: 2026, month: 5, day: 28 },
			})
			event.createItem({
				title: "Food log",
				description: "Boiled potatoes",
				at: { year: 2026, month: 5, day: 28 },
			})

			expect(event.queryItems({ query: "πονοκέφαλος" }).map((item) => item.title)).toEqual(["Ημικρανία"])
		} finally {
			event.db.close()
		}
	})

	it("updates and deletes event items", () => {
		const event = createEventDb(":memory:")
		try {
			const item = event.createItem({
				title: "Appointment",
				at: { year: 2026, month: 5, day: 28, hour: 10 },
				until: { year: 2026, month: 5, day: 28, hour: 11 },
			})

			const updated = event.updateItem(item.id, {
				title: "Moved appointment",
				until: null,
				recurrence: { "@type": "RecurrenceRule", frequency: "weekly", count: 2 },
			})
			expect(updated).toMatchObject({
				id: item.id,
				title: "Moved appointment",
				until: null,
				recurrence: { "@type": "RecurrenceRule", frequency: "weekly", count: 2 },
			})

			expect(event.deleteItem(item.id)).toBe(true)
			expect(event.getItem(item.id)).toBeNull()
		} finally {
			event.db.close()
		}
	})
})
