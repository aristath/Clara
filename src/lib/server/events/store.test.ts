import { afterEach, describe, expect, it, vi } from "vitest"
import {
	createEventStore,
	dateEpochMs,
	nextRecurrenceDateParts,
	nextRecurrenceOccurrence,
	previousRecurrenceOccurrence,
} from "./store"

afterEach(() => vi.useRealTimers())

describe("event store", () => {
	it("commits typed calendar mutation events with source identity and calendar scope", async () => {
		vi.useFakeTimers()
		const event = createEventStore(":memory:")
		const lineage = ["11111111-1111-4111-8111-111111111111"]
		try {
			vi.setSystemTime(1_000)
			const item = await event.createItem(
				{
					title: "Dentist appointment",
					description: "Cleaning",
					metadata: { location: "Athens clinic" },
					at: { year: 2026, month: 9, day: 3, hour: 10, timeZone: "Europe/Athens" },
					duration: "PT1H",
				},
				{ automationLineage: lineage },
			)
			vi.setSystemTime(2_000)
			await event.updateItem(item.id, { title: "Dental cleaning" })
			vi.setSystemTime(3_000)
			event.deleteItem(item.id)

			const events = event.outbox.pending(3_000).map((entry) => entry.event)
			expect(events.map((entry) => entry.payload.event)).toEqual(["created", "updated", "deleted"])
			expect(events[0]).toMatchObject({
				kind: "calendar",
				occurredAt: 1_000,
				lineageRuleIds: lineage,
				payload: {
					event: "created",
					eventId: item.id,
					calendarId: "clara",
					title: "Dentist appointment",
					description: "Cleaning",
					at: { year: 2026, month: 9, day: 3, hour: 10, timeZone: "Europe/Athens" },
					duration: "PT1H",
					location: "Athens clinic",
					source: "core",
				},
			})
			expect(events[2]?.payload.title).toBe("Dental cleaning")
			expect(event.getItem(item.id)).toBeNull()
		} finally {
			event.close()
		}
	})

	it("preserves unrelated provider metadata without interpreting its calendar identity", async () => {
		vi.useFakeTimers()
		vi.setSystemTime(1_000)
		const event = createEventStore(":memory:")
		try {
			await event.createItem({
				title: "Core event",
				at: { year: 2026, month: 9, day: 1, timeZone: "Europe/Athens" },
			})
			vi.setSystemTime(2_000)
			await event.createItem({
				title: "Imported event",
				at: { year: 2026, month: 9, day: 2, timeZone: "Europe/Athens" },
				metadata: { calendarId: "family" },
			})
			const events = event.outbox.pending(2_000)
			expect(events.map((entry) => entry.event.payload.calendarId)).toEqual(["clara", "clara"])
		} finally {
			event.close()
		}
	})

	it("rolls back the calendar mutation when its durable event cannot be committed", async () => {
		const event = createEventStore(":memory:")
		try {
			const write = event.files.records.write.bind(event.files.records)
			vi.spyOn(event.files.records, "write").mockImplementation((path, value, parse) => {
				if (path.startsWith("operations/")) throw new Error("outbox unavailable")
				return write(path, value, parse)
			})
			await expect(
				(async () =>
					await event.createItem({
						title: "Never half-commit",
						at: { year: 2026, month: 9, day: 1, timeZone: "Europe/Athens" },
					}))(),
			).rejects.toThrow("outbox unavailable")
			expect(event.queryItems({})).toEqual([])
		} finally {
			event.close()
		}
	})

	it("advances reusable recurrence rules without shifting zoned wall time", async () => {
		expect(
			await nextRecurrenceDateParts(
				{ year: 2026, month: 3, day: 28, hour: 9, minute: 30, timeZone: "Europe/Athens" },
				{ "@type": "RecurrenceRule", frequency: "daily", count: 2 },
			),
		).toEqual({ year: 2026, month: 3, day: 29, hour: 9, minute: 30, timeZone: "Europe/Athens" })
		expect(
			await nextRecurrenceDateParts(
				{ year: 2026, month: 3, day: 28, hour: 9, minute: 30, timeZone: "Europe/Athens" },
				{ "@type": "RecurrenceRule", frequency: "daily", count: 1 },
			),
		).toBeNull()
	})

	it("finds exact adjacent recurring instants with count and DST semantics intact", async () => {
		const at = { year: 2026, month: 3, day: 28, hour: 9, minute: 0, timeZone: "Europe/Athens" }
		const recurrence = { "@type": "RecurrenceRule", frequency: "daily", count: 3 }
		const firstEpoch = await dateEpochMs(at)
		const second = await nextRecurrenceOccurrence(at, recurrence, firstEpoch)
		expect(second).toEqual({
			at: { year: 2026, month: 3, day: 29, hour: 9, minute: 0, timeZone: "Europe/Athens" },
			epochMs: Date.UTC(2026, 2, 29, 6),
		})
		expect(await previousRecurrenceOccurrence(at, recurrence, second!.epochMs, true)).toEqual(second)
		expect(await nextRecurrenceOccurrence(at, recurrence, second!.epochMs)).toEqual({
			at: { year: 2026, month: 3, day: 30, hour: 9, minute: 0, timeZone: "Europe/Athens" },
			epochMs: Date.UTC(2026, 2, 30, 6),
		})
		expect(await nextRecurrenceOccurrence(at, recurrence, Date.UTC(2026, 2, 30, 6))).toBeNull()
	})

	it("omits a recurring wall time skipped by daylight saving when searching around an instant", async () => {
		const at = { year: 2026, month: 3, day: 28, hour: 3, minute: 30, timeZone: "Europe/Athens" }
		const recurrence = { "@type": "RecurrenceRule", frequency: "daily", count: 3, skip: "omit" }
		const next = await nextRecurrenceOccurrence(at, recurrence, await dateEpochMs(at))
		expect(next).toEqual({
			at: { year: 2026, month: 3, day: 30, hour: 3, minute: 30, timeZone: "Europe/Athens" },
			epochMs: Date.UTC(2026, 2, 30, 0, 30),
		})
	})

	it("stores complete event records with stable timestamps", async () => {
		vi.useFakeTimers()
		vi.setSystemTime(1_000)
		const event = createEventStore(":memory:")
		try {
			const item = await event.createItem({
				title: "John's birthday",
				description: "Turning 40 this year",
				allDay: true,
				metadata: { birth_year: 1986 },
				at: { month: 5, day: 24, timeZone: "Europe/Athens" },
				recurrence: { "@type": "RecurrenceRule", frequency: "yearly" },
			})

			expect(item).toMatchObject({
				id: 1,
				title: "John's birthday",
				description: "Turning 40 this year",
				allDay: true,
				metadata: { birth_year: 1986 },
				at: { month: 5, day: 24, timeZone: "Europe/Athens" },
				duration: "PT0S",
				recurrence: { "@type": "RecurrenceRule", frequency: "yearly" },
			})

			const row = event.files.get(item.id)!
			expect(row.metadata).toEqual({ birth_year: 1986 })
			expect(row.at).toEqual({ month: 5, day: 24, timeZone: "Europe/Athens" })
			expect(row.duration).toBe("PT0S")
			expect(row.recurrence).toEqual({ "@type": "RecurrenceRule", frequency: "yearly" })
			expect(row.createdAt).toBe(1000)
			expect(row.updatedAt).toBe(1000)

			vi.setSystemTime(2_000)
			await event.updateItem(item.id, { title: "John's birthday party" })
			expect(event.files.get(item.id)).toMatchObject({ createdAt: 1000, updatedAt: 2000 })
		} finally {
			event.close()
			vi.useRealTimers()
		}
	})

	it("expands daily interval occurrences across a requested range", async () => {
		const event = createEventStore(":memory:")
		try {
			await event.createItem({
				title: "Take medication",
				at: { year: 2026, month: 5, day: 28, hour: 9, minute: 0, timeZone: "Europe/Athens" },
				recurrence: { "@type": "RecurrenceRule", frequency: "daily", interval: 2 },
			})

			const occurrences = (
				await event.queryOccurrences({
					from: { year: 2026, month: 5, day: 28, timeZone: "Europe/Athens" },
					to: { year: 2026, month: 6, day: 4, timeZone: "Europe/Athens" },
				})
			).occurrences

			expect(occurrences.map((occurrence) => occurrence.at)).toEqual([
				{ year: 2026, month: 5, day: 28, hour: 9, minute: 0, timeZone: "Europe/Athens" },
				{ year: 2026, month: 5, day: 30, hour: 9, minute: 0, timeZone: "Europe/Athens" },
				{ year: 2026, month: 6, day: 1, hour: 9, minute: 0, timeZone: "Europe/Athens" },
				{ year: 2026, month: 6, day: 3, hour: 9, minute: 0, timeZone: "Europe/Athens" },
			])
		} finally {
			event.close()
		}
	})

	it("bounds dense recurrence expansion and reports truncation", async () => {
		const event = createEventStore(":memory:")
		try {
			await event.createItem({
				title: "Heartbeat",
				at: { year: 2026, month: 8, day: 27, hour: 9, timeZone: "Europe/Athens" },
				recurrence: { "@type": "RecurrenceRule", frequency: "secondly" },
			})

			const result = await event.queryOccurrences({
				from: { year: 2026, month: 8, day: 27, hour: 9, timeZone: "Europe/Athens" },
				to: { year: 2026, month: 8, day: 27, hour: 10, timeZone: "Europe/Athens" },
				limit: 3,
			})

			expect(result.truncated).toBe(true)
			expect(result.occurrences).toHaveLength(3)
			await expect(
				(async () =>
					await event.queryOccurrences({
						from: { year: 2026, month: 8, day: 27, timeZone: "Europe/Athens" },
						to: { year: 2026, month: 8, day: 28, timeZone: "Europe/Athens" },
						limit: 0,
					}))(),
			).rejects.toThrow("occurrence limit")
		} finally {
			event.close()
		}
	})

	it("keeps recurring wall time stable across daylight-saving changes", async () => {
		const event = createEventStore(":memory:")
		try {
			await event.createItem({
				title: "Morning briefing",
				at: { year: 2026, month: 3, day: 28, hour: 9, minute: 0, timeZone: "Europe/Athens" },
				recurrence: { "@type": "RecurrenceRule", frequency: "daily", count: 3 },
			})

			const occurrences = (
				await event.queryOccurrences({
					from: { year: 2026, month: 3, day: 28, timeZone: "Europe/Athens" },
					to: { year: 2026, month: 3, day: 31, timeZone: "Europe/Athens" },
				})
			).occurrences
			expect(occurrences.map((occurrence) => occurrence.at)).toEqual([
				{ year: 2026, month: 3, day: 28, hour: 9, minute: 0, timeZone: "Europe/Athens" },
				{ year: 2026, month: 3, day: 29, hour: 9, minute: 0, timeZone: "Europe/Athens" },
				{ year: 2026, month: 3, day: 30, hour: 9, minute: 0, timeZone: "Europe/Athens" },
			])

			const atSixUtc = (
				await event.queryOccurrences({
					from: { year: 2026, month: 3, day: 29, hour: 6, timeZone: "UTC" },
					to: { year: 2026, month: 3, day: 29, hour: 6, timeZone: "UTC" },
				})
			).occurrences
			const atSevenUtc = (
				await event.queryOccurrences({
					from: { year: 2026, month: 3, day: 29, hour: 7, timeZone: "UTC" },
					to: { year: 2026, month: 3, day: 29, hour: 7, timeZone: "UTC" },
				})
			).occurrences
			expect(atSixUtc.map((occurrence) => occurrence.title)).toEqual(["Morning briefing"])
			expect(atSevenUtc).toEqual([])
		} finally {
			event.close()
		}
	})

	it("applies native additional dates, exclusions, moved occurrences and cancellations", async () => {
		const event = createEventStore(":memory:")
		const at = (day: number, hour = 9) => ({ year: 2026, month: 8, day, hour, timeZone: "UTC" })
		try {
			const master = await event.createItem({
				title: "Series",
				at: at(3),
				recurrence: { "@type": "RecurrenceRule", frequency: "daily", count: 5 },
				additionalDates: [at(10)],
				excludedDates: [at(4)],
				exclusionRules: [
					{ "@type": "RecurrenceRule", frequency: "weekly", byDay: [{ "@type": "NDay", day: "we" }] },
				],
				exceptions: [
					{ originalStart: Date.UTC(2026, 7, 6, 9), replacement: { title: "Moved instance", at: at(8, 11) } },
					{ originalStart: Date.UTC(2026, 7, 7, 9) },
				],
				metadata: { sourceNote: "Preserved unrelated data" },
			})
			const rows = (
				await event.queryOccurrences({
					from: { year: 2026, month: 8, day: 3, timeZone: "Europe/Athens" },
					to: { year: 2026, month: 8, day: 11, timeZone: "Europe/Athens" },
				})
			).occurrences
			expect(rows.map((row) => [row.title, row.at.day])).toEqual([
				["Series", 3],
				["Moved instance", 8],
				["Series", 10],
			])
			expect(rows.every((row) => row.itemId === master.id && row.recurring)).toBe(true)
			await event.updateItem(master.id, {
				recurrence: { "@type": "RecurrenceRule", frequency: "daily", count: 2 },
			})
			const changed = (
				await event.queryOccurrences({
					from: { year: 2026, month: 8, day: 3, timeZone: "Europe/Athens" },
					to: { year: 2026, month: 8, day: 11, timeZone: "Europe/Athens" },
				})
			).occurrences
			expect(changed.map((row) => row.at.day)).toEqual([3, 8, 10])
			expect(event.getItem(master.id)?.metadata).toEqual({ sourceNote: "Preserved unrelated data" })
		} finally {
			event.close()
		}
	})
	it("clears native schedule lists and restores the original occurrence", async () => {
		const events = createEventStore(":memory:")
		try {
			const at = { year: 2026, month: 1, day: 1, hour: 9, timeZone: "Europe/Athens" }
			const source = await events.createItem({
				title: "Series",
				at,
				recurrence: { "@type": "RecurrenceRule", frequency: "daily", count: 2 },
				additionalDates: [{ ...at, day: 5 }],
				excludedDates: [at],
				exclusionRules: [{ "@type": "RecurrenceRule", frequency: "monthly" }],
				exceptions: [{ originalStart: Date.UTC(2026, 0, 2, 9) }],
			})
			await events.updateItem(source.id, {
				additionalDates: [],
				excludedDates: [],
				exclusionRules: [],
				exceptions: [],
			})
			const stored = events.getItem(source.id)!
			for (const key of ["additionalDates", "excludedDates", "exclusionRules", "exceptions"] as const)
				expect(stored[key] ?? []).toEqual([])
			const rows = (
				await events.queryOccurrences({
					from: { year: 2026, month: 1, day: 1, timeZone: "Europe/Athens" },
					to: { year: 2026, month: 1, day: 6, timeZone: "Europe/Athens" },
				})
			).occurrences
			expect(rows.map((row) => row.at.day)).toEqual([1, 2])
		} finally {
			events.close()
		}
	})

	it("resolves native additional and excluded dates across daylight-saving changes", async () => {
		const event = createEventStore(":memory:")
		const at = (day: number) => ({ year: 2026, month: 3, day, hour: 9, timeZone: "Europe/Athens" })
		try {
			await event.createItem({
				title: "Athens series",
				at: at(28),
				recurrence: { "@type": "RecurrenceRule", frequency: "daily", count: 3 },
				additionalDates: [at(31)],
				excludedDates: [at(29)],
			})
			const rows = (
				await event.queryOccurrences({
					from: { year: 2026, month: 3, day: 28, timeZone: "Europe/Athens" },
					to: { year: 2026, month: 4, day: 1, timeZone: "Europe/Athens" },
				})
			).occurrences
			expect(rows.map((row) => row.at.day)).toEqual([28, 30, 31])
			expect(rows.map((row) => row.startEpochMs)).toEqual([
				Date.UTC(2026, 2, 28, 7),
				Date.UTC(2026, 2, 30, 6),
				Date.UTC(2026, 2, 31, 6),
			])
		} finally {
			event.close()
		}
	})

	it("shifts clock-change gaps forward and rejects unknown zones", async () => {
		const event = createEventStore(":memory:")
		try {
			const shifted = await event.createItem({
				title: "Clock change",
				at: { year: 2026, month: 3, day: 29, hour: 3, minute: 30 },
			})
			expect(shifted.at).toMatchObject({ hour: 4, minute: 30, timeZone: "Europe/Athens" })
			await expect(
				(async () =>
					await event.createItem({
						title: "Bad zone",
						at: { year: 2026, month: 3, day: 29, hour: 9, timeZone: "Somewhere/Imaginary" },
					}))(),
			).rejects.toThrow("invalid time zone")
		} finally {
			event.close()
		}
	})

	it("omits a recurring local time that does not exist during a daylight-saving jump", async () => {
		const event = createEventStore(":memory:")
		try {
			await event.createItem({
				title: "Nightly task",
				at: { year: 2026, month: 3, day: 28, hour: 3, minute: 30, timeZone: "Europe/Athens" },
				recurrence: { "@type": "RecurrenceRule", frequency: "daily", count: 3, skip: "omit" },
			})

			const occurrences = (
				await event.queryOccurrences({
					from: { year: 2026, month: 3, day: 28, timeZone: "Europe/Athens" },
					to: { year: 2026, month: 3, day: 31, timeZone: "Europe/Athens" },
				})
			).occurrences
			expect(occurrences.map((occurrence) => occurrence.at)).toEqual([
				{ year: 2026, month: 3, day: 28, hour: 3, minute: 30, timeZone: "Europe/Athens" },
				{ year: 2026, month: 3, day: 30, hour: 3, minute: 30, timeZone: "Europe/Athens" },
				{ year: 2026, month: 3, day: 31, hour: 3, minute: 30, timeZone: "Europe/Athens" },
			])
		} finally {
			event.close()
		}
	})

	it("keeps calendar-day durations aligned to local time across daylight saving", async () => {
		const event = createEventStore(":memory:")
		try {
			await event.createItem({
				title: "Athens day",
				at: { year: 2026, month: 3, day: 28, hour: 9, minute: 0, timeZone: "Europe/Athens" },
				duration: "P1D",
			})

			const beforeLocalEnd = (
				await event.queryOccurrences({
					from: { year: 2026, month: 3, day: 29, hour: 5, minute: 30, timeZone: "UTC" },
					to: { year: 2026, month: 3, day: 29, hour: 5, minute: 30, timeZone: "UTC" },
				})
			).occurrences
			const afterLocalEnd = (
				await event.queryOccurrences({
					from: { year: 2026, month: 3, day: 29, hour: 6, minute: 30, timeZone: "UTC" },
					to: { year: 2026, month: 3, day: 29, hour: 6, minute: 30, timeZone: "UTC" },
				})
			).occurrences

			expect(beforeLocalEnd.map((occurrence) => occurrence.title)).toEqual(["Athens day"])
			expect(afterLocalEnd).toEqual([])
		} finally {
			event.close()
		}
	})

	it("lists items whose duration overlaps the requested range", async () => {
		const event = createEventStore(":memory:")
		try {
			await event.createItem({
				title: "Migraine",
				at: { year: 2026, month: 5, day: 27, hour: 23, timeZone: "Europe/Athens" },
				duration: "PT3H",
			})

			const occurrences = (
				await event.queryOccurrences({
					from: { year: 2026, month: 5, day: 28, timeZone: "Europe/Athens" },
					to: { year: 2026, month: 5, day: 28, timeZone: "Europe/Athens" },
				})
			).occurrences

			expect(occurrences).toMatchObject([
				{
					itemId: 1,
					title: "Migraine",
					at: { year: 2026, month: 5, day: 27, hour: 23, timeZone: "Europe/Athens" },
					duration: "PT3H",
					recurring: false,
				},
			])
		} finally {
			event.close()
		}
	})

	it("treats all-day items as covering the whole day when no duration is set", async () => {
		const event = createEventStore(":memory:")
		try {
			await event.createItem({
				title: "John's birthday",
				allDay: true,
				at: { year: 2026, month: 5, day: 24, timeZone: "Europe/Athens" },
			})

			const midday = (
				await event.queryOccurrences({
					from: { year: 2026, month: 5, day: 24, hour: 12, timeZone: "Europe/Athens" },
					to: { year: 2026, month: 5, day: 24, hour: 18, timeZone: "Europe/Athens" },
				})
			).occurrences
			const nextDay = (
				await event.queryOccurrences({
					from: { year: 2026, month: 5, day: 25, timeZone: "Europe/Athens" },
					to: { year: 2026, month: 5, day: 25, timeZone: "Europe/Athens" },
				})
			).occurrences

			expect(midday.map((occurrence) => occurrence.title)).toEqual(["John's birthday"])
			expect(nextDay).toEqual([])
		} finally {
			event.close()
		}
	})

	it("expands yearly partial-date occurrences", async () => {
		const event = createEventStore(":memory:")
		try {
			await event.createItem({
				title: "John's birthday",
				allDay: true,
				at: { month: 5, day: 24, timeZone: "Europe/Athens" },
				recurrence: { "@type": "RecurrenceRule", frequency: "yearly" },
			})

			const occurrences = (
				await event.queryOccurrences({
					from: { year: 2026, month: 5, day: 1, timeZone: "Europe/Athens" },
					to: { year: 2026, month: 5, day: 31, timeZone: "Europe/Athens" },
				})
			).occurrences

			expect(occurrences).toMatchObject([
				{
					itemId: 1,
					title: "John's birthday",
					at: { year: 2026, month: 5, day: 24, timeZone: "Europe/Athens" },
					recurring: true,
				},
			])
		} finally {
			event.close()
		}
	})

	it("lets rrule omit invalid leap-day recurrence instances", async () => {
		const event = createEventStore(":memory:")
		try {
			await event.createItem({
				title: "Leap birthday",
				allDay: true,
				at: { month: 2, day: 29, timeZone: "Europe/Athens" },
				recurrence: { "@type": "RecurrenceRule", frequency: "yearly" },
			})

			const nonLeapYear = (
				await event.queryOccurrences({
					from: { year: 2025, month: 2, day: 1, timeZone: "Europe/Athens" },
					to: { year: 2025, month: 3, day: 1, timeZone: "Europe/Athens" },
				})
			).occurrences
			const leapYear = (
				await event.queryOccurrences({
					from: { year: 2028, month: 2, day: 1, timeZone: "Europe/Athens" },
					to: { year: 2028, month: 3, day: 1, timeZone: "Europe/Athens" },
				})
			).occurrences

			expect(nonLeapYear).toEqual([])
			expect(leapYear).toMatchObject([
				{
					itemId: 1,
					title: "Leap birthday",
					at: { year: 2028, month: 2, day: 29, timeZone: "Europe/Athens" },
					recurring: true,
				},
			])
		} finally {
			event.close()
		}
	})

	it("expands nth weekday monthly occurrences", async () => {
		const event = createEventStore(":memory:")
		try {
			await event.createItem({
				title: "Second Wednesday",
				at: { year: 2026, month: 1, day: 1, hour: 9, minute: 0, timeZone: "Europe/Athens" },
				recurrence: {
					"@type": "RecurrenceRule",
					frequency: "monthly",
					byDay: [{ "@type": "NDay", day: "we", nthOfPeriod: 2 }],
				},
			})

			const occurrences = (
				await event.queryOccurrences({
					from: { year: 2026, month: 5, day: 1, timeZone: "Europe/Athens" },
					to: { year: 2026, month: 5, day: 31, timeZone: "Europe/Athens" },
				})
			).occurrences

			expect(occurrences.map((occurrence) => occurrence.at)).toEqual([
				{ year: 2026, month: 5, day: 13, hour: 9, minute: 0, timeZone: "Europe/Athens" },
			])
		} finally {
			event.close()
		}
	})

	it("supports JSCalendar byMonth strings", async () => {
		const event = createEventStore(":memory:")
		try {
			await event.createItem({
				title: "Quarterly check",
				at: { year: 2026, month: 1, day: 5, hour: 10, timeZone: "Europe/Athens" },
				recurrence: {
					"@type": "RecurrenceRule",
					frequency: "yearly",
					byMonth: ["1", "4", "7", "10"],
					byMonthDay: [5],
				},
			})

			const occurrences = (
				await event.queryOccurrences({
					from: { year: 2026, month: 4, day: 1, timeZone: "Europe/Athens" },
					to: { year: 2026, month: 7, day: 31, timeZone: "Europe/Athens" },
				})
			).occurrences

			expect(occurrences.map((occurrence) => occurrence.at)).toEqual([
				{ year: 2026, month: 4, day: 5, hour: 10, timeZone: "Europe/Athens" },
				{ year: 2026, month: 7, day: 5, hour: 10, timeZone: "Europe/Athens" },
			])
		} finally {
			event.close()
		}
	})

	it("rejects invalid date parts before storing", async () => {
		const event = createEventStore(":memory:")
		try {
			await expect(
				(async () =>
					await event.createItem({
						title: "Impossible",
						at: { year: 2026, month: 99, day: 1, timeZone: "Europe/Athens" },
					}))(),
			).rejects.toThrow("month")

			await expect(
				(async () =>
					await event.createItem({
						title: "Impossible",
						at: { year: 2026, month: 2, day: 29, timeZone: "Europe/Athens" },
					}))(),
			).rejects.toThrow("invalid calendar date")

			await expect(
				(async () =>
					await event.createItem({
						title: "Bad duration",
						at: { year: 2026, month: 5, day: 28, hour: 10, timeZone: "Europe/Athens" },
						duration: "1 hour",
					}))(),
			).rejects.toThrow("duration must be an ISO 8601 duration")

			await expect(
				(async () =>
					await event.createItem({
						title: "Bad duration",
						at: { year: 2026, month: 5, day: 28, hour: 10, timeZone: "Europe/Athens" },
						duration: "nonsense",
					}))(),
			).rejects.toThrow("duration must be")
		} finally {
			event.close()
		}
	})

	it("rejects recurrence rules with unstable partial anchors", async () => {
		const event = createEventStore(":memory:")
		try {
			await expect(
				(async () =>
					await event.createItem({
						title: "Every other birthday",
						at: { month: 5, day: 24, timeZone: "Europe/Athens" },
						recurrence: { "@type": "RecurrenceRule", frequency: "yearly", interval: 2 },
					}))(),
			).rejects.toThrow("recurrence requires a complete date")

			await expect(
				(async () =>
					await event.createItem({
						title: "Partial monthly",
						at: { day: 24 },
						recurrence: { "@type": "RecurrenceRule", frequency: "monthly" },
					}))(),
			).rejects.toThrow("recurrence requires a complete date")
		} finally {
			event.close()
		}
	})

	it("accepts omitted rule tags, empty filters and combined endings", async () => {
		const store = createEventStore(":memory:")
		try {
			const row = await store.createItem({
				title: "Simple",
				at: "2026-01-05 09:00",
				recurrence: { frequency: "monthly", byDay: [], count: 2, until: "2026-06-01" },
			})
			expect(row.recurrence).toMatchObject({ "@type": "RecurrenceRule", frequency: "monthly", count: 2 })
			const page = await store.queryOccurrences({ from: "2026-01-01", to: "2026-12-31" })
			expect(page.occurrences.map((r) => r.at.month)).toEqual([1, 2])
		} finally {
			store.close()
		}
	})

	it("queries non-ASCII text", async () => {
		const event = createEventStore(":memory:")
		try {
			await event.createItem({
				title: "Ημικρανία",
				description: "Πονοκέφαλος το βράδυ",
				at: { year: 2026, month: 5, day: 28, timeZone: "Europe/Athens" },
			})
			await event.createItem({
				title: "Food log",
				description: "Boiled potatoes",
				at: { year: 2026, month: 5, day: 28, timeZone: "Europe/Athens" },
			})

			expect(event.queryItems({ query: "πονοκέφαλος" }).map((item) => item.title)).toEqual(["Ημικρανία"])
		} finally {
			event.close()
		}
	})

	it("updates and deletes event items", async () => {
		const event = createEventStore(":memory:")
		try {
			const item = await event.createItem({
				title: "Appointment",
				at: { year: 2026, month: 5, day: 28, hour: 10, timeZone: "Europe/Athens" },
				duration: "pt1h",
			})
			expect(item.duration).toBe("PT1H")

			const updated = await event.updateItem(item.id, {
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
			event.close()
		}
	})
})
