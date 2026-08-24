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
				duration: "PT0S",
				recurrence: { "@type": "RecurrenceRule", frequency: "yearly" },
			})

			const row = event.db
				.prepare("SELECT metadata, at, duration, recurrence FROM event_items WHERE id = 1")
				.get() as {
				metadata: string
				at: string
				duration: string
				recurrence: string
			}
			expect(JSON.parse(row.metadata)).toEqual({ birth_year: 1986 })
			expect(JSON.parse(row.at)).toEqual({ month: 5, day: 24 })
			expect(row.duration).toBe("PT0S")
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

	it("keeps recurring wall time stable across daylight-saving changes", () => {
		const event = createEventDb(":memory:")
		try {
			event.createItem({
				title: "Morning briefing",
				at: { year: 2026, month: 3, day: 28, hour: 9, minute: 0, timeZone: "Europe/Athens" },
				recurrence: { "@type": "RecurrenceRule", frequency: "daily", count: 3 },
			})

			const occurrences = event.listOccurrences({
				from: { year: 2026, month: 3, day: 28 },
				to: { year: 2026, month: 3, day: 31 },
			})
			expect(occurrences.map((occurrence) => occurrence.at)).toEqual([
				{ year: 2026, month: 3, day: 28, hour: 9, minute: 0, timeZone: "Europe/Athens" },
				{ year: 2026, month: 3, day: 29, hour: 9, minute: 0, timeZone: "Europe/Athens" },
				{ year: 2026, month: 3, day: 30, hour: 9, minute: 0, timeZone: "Europe/Athens" },
			])

			const atSixUtc = event.listOccurrences({
				from: { year: 2026, month: 3, day: 29, hour: 6 },
				to: { year: 2026, month: 3, day: 29, hour: 6 },
			})
			const atSevenUtc = event.listOccurrences({
				from: { year: 2026, month: 3, day: 29, hour: 7 },
				to: { year: 2026, month: 3, day: 29, hour: 7 },
			})
			expect(atSixUtc.map((occurrence) => occurrence.title)).toEqual(["Morning briefing"])
			expect(atSevenUtc).toEqual([])
		} finally {
			event.db.close()
		}
	})

	it("rejects invalid zones and wall times skipped by daylight saving", () => {
		const event = createEventDb(":memory:")
		try {
			expect(() =>
				event.createItem({
					title: "Impossible local time",
					at: { year: 2026, month: 3, day: 29, hour: 3, minute: 30, timeZone: "Europe/Athens" },
				}),
			).toThrow("not a valid local time")
			expect(() =>
				event.createItem({
					title: "Bad zone",
					at: { year: 2026, month: 3, day: 29, hour: 9, timeZone: "Somewhere/Imaginary" },
				}),
			).toThrow("IANA time-zone identifier")
		} finally {
			event.db.close()
		}
	})

	it("omits a recurring local time that does not exist during a daylight-saving jump", () => {
		const event = createEventDb(":memory:")
		try {
			event.createItem({
				title: "Nightly task",
				at: { year: 2026, month: 3, day: 28, hour: 3, minute: 30, timeZone: "Europe/Athens" },
				recurrence: { "@type": "RecurrenceRule", frequency: "daily", count: 3, skip: "omit" },
			})

			const occurrences = event.listOccurrences({
				from: { year: 2026, month: 3, day: 28 },
				to: { year: 2026, month: 3, day: 31 },
			})
			expect(occurrences.map((occurrence) => occurrence.at)).toEqual([
				{ year: 2026, month: 3, day: 28, hour: 3, minute: 30, timeZone: "Europe/Athens" },
				{ year: 2026, month: 3, day: 30, hour: 3, minute: 30, timeZone: "Europe/Athens" },
			])
		} finally {
			event.db.close()
		}
	})

	it("keeps calendar-day durations aligned to local time across daylight saving", () => {
		const event = createEventDb(":memory:")
		try {
			event.createItem({
				title: "Athens day",
				at: { year: 2026, month: 3, day: 28, hour: 9, minute: 0, timeZone: "Europe/Athens" },
				duration: "P1D",
			})

			const beforeLocalEnd = event.listOccurrences({
				from: { year: 2026, month: 3, day: 29, hour: 5, minute: 30 },
				to: { year: 2026, month: 3, day: 29, hour: 5, minute: 30 },
			})
			const afterLocalEnd = event.listOccurrences({
				from: { year: 2026, month: 3, day: 29, hour: 6, minute: 30 },
				to: { year: 2026, month: 3, day: 29, hour: 6, minute: 30 },
			})

			expect(beforeLocalEnd.map((occurrence) => occurrence.title)).toEqual(["Athens day"])
			expect(afterLocalEnd).toEqual([])
		} finally {
			event.db.close()
		}
	})

	it("lists items whose duration overlaps the requested range", () => {
		const event = createEventDb(":memory:")
		try {
			event.createItem({
				title: "Migraine",
				at: { year: 2026, month: 5, day: 27, hour: 23 },
				duration: "PT3H",
			})

			const occurrences = event.listOccurrences({
				from: { year: 2026, month: 5, day: 28 },
				to: { year: 2026, month: 5, day: 28 },
			})

			expect(occurrences).toMatchObject([
				{
					itemId: 1,
					title: "Migraine",
					at: { year: 2026, month: 5, day: 27, hour: 23 },
					duration: "PT3H",
					recurring: false,
				},
			])
		} finally {
			event.db.close()
		}
	})

	it("treats all-day items as covering the whole day when no duration is set", () => {
		const event = createEventDb(":memory:")
		try {
			event.createItem({
				title: "John's birthday",
				allDay: true,
				at: { year: 2026, month: 5, day: 24 },
			})

			const midday = event.listOccurrences({
				from: { year: 2026, month: 5, day: 24, hour: 12 },
				to: { year: 2026, month: 5, day: 24, hour: 18 },
			})
			const nextDay = event.listOccurrences({
				from: { year: 2026, month: 5, day: 25 },
				to: { year: 2026, month: 5, day: 25 },
			})

			expect(midday.map((occurrence) => occurrence.title)).toEqual(["John's birthday"])
			expect(nextDay).toEqual([])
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

	it("lets rrule omit invalid leap-day recurrence instances", () => {
		const event = createEventDb(":memory:")
		try {
			event.createItem({
				title: "Leap birthday",
				allDay: true,
				at: { month: 2, day: 29 },
				recurrence: { "@type": "RecurrenceRule", frequency: "yearly" },
			})

			const nonLeapYear = event.listOccurrences({
				from: { year: 2025, month: 2, day: 1 },
				to: { year: 2025, month: 3, day: 1 },
			})
			const leapYear = event.listOccurrences({
				from: { year: 2028, month: 2, day: 1 },
				to: { year: 2028, month: 3, day: 1 },
			})

			expect(nonLeapYear).toEqual([])
			expect(leapYear).toMatchObject([
				{
					itemId: 1,
					title: "Leap birthday",
					at: { year: 2028, month: 2, day: 29 },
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
			expect(() =>
				event.createItem({
					title: "Impossible",
					at: { year: 2026, month: 99, day: 1 },
				}),
			).toThrow("at.month")

			expect(() =>
				event.createItem({
					title: "Impossible",
					at: { year: 2026, month: 2, day: 29 },
				}),
			).toThrow("at has invalid date parts")

			expect(() =>
				event.createItem({
					title: "Bad duration",
					at: { year: 2026, month: 5, day: 28, hour: 10 },
					duration: "1 hour",
				}),
			).toThrow("duration must be an ISO 8601 duration string")

			expect(() =>
				event.createItem({
					title: "Bad duration",
					at: { year: 2026, month: 5, day: 28, hour: 10 },
					duration: "P1WT1H",
				}),
			).toThrow("duration weeks cannot be combined")
		} finally {
			event.db.close()
		}
	})

	it("rejects recurrence rules with unstable partial anchors", () => {
		const event = createEventDb(":memory:")
		try {
			expect(() =>
				event.createItem({
					title: "Every other birthday",
					at: { month: 5, day: 24 },
					recurrence: { "@type": "RecurrenceRule", frequency: "yearly", interval: 2 },
				}),
			).toThrow("recurrence requires at.year")

			expect(() =>
				event.createItem({
					title: "Partial monthly",
					at: { day: 24 },
					recurrence: { "@type": "RecurrenceRule", frequency: "monthly" },
				}),
			).toThrow("recurrence requires at.year")
		} finally {
			event.db.close()
		}
	})

	it("rejects non-standard or empty recurrence arrays", () => {
		const event = createEventDb(":memory:")
		try {
			expect(() =>
				event.createItem({
					title: "Bad byMonth",
					at: { year: 2026, month: 1, day: 5 },
					recurrence: { "@type": "RecurrenceRule", frequency: "yearly", byMonth: [1] },
				}),
			).toThrow("recurrence.byMonth")

			expect(() =>
				event.createItem({
					title: "Empty byDay",
					at: { year: 2026, month: 1, day: 5 },
					recurrence: { "@type": "RecurrenceRule", frequency: "monthly", byDay: [] },
				}),
			).toThrow("recurrence.byDay")

			expect(() =>
				event.createItem({
					title: "Count and until",
					at: { year: 2026, month: 1, day: 5 },
					recurrence: {
						"@type": "RecurrenceRule",
						frequency: "monthly",
						count: 2,
						until: "2026-12-31T00:00",
					},
				}),
			).toThrow("count and until")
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
				duration: "pt1h",
			})
			expect(item.duration).toBe("PT1H")

			const updated = event.updateItem(item.id, {
				title: "Moved appointment",
				duration: null,
				recurrence: { "@type": "RecurrenceRule", frequency: "weekly", count: 2 },
			})
			expect(updated).toMatchObject({
				id: item.id,
				title: "Moved appointment",
				duration: "PT0S",
				recurrence: { "@type": "RecurrenceRule", frequency: "weekly", count: 2 },
			})

			expect(event.deleteItem(item.id)).toBe(true)
			expect(event.getItem(item.id)).toBeNull()
		} finally {
			event.db.close()
		}
	})
})
