import Database from "better-sqlite3"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it, vi } from "vitest"
import { pendingAutomationEvents } from "../automations/event-outbox"
import {
	createEventDb,
	datePartsToEpochMs,
	nextRecurrenceDateParts,
	nextRecurrenceOccurrence,
	previousRecurrenceOccurrence,
} from "./store"

afterEach(() => vi.useRealTimers())

describe("event store", () => {
	it("commits typed calendar mutation events with source identity and calendar scope", () => {
		vi.useFakeTimers()
		const event = createEventDb(":memory:")
		const lineage = ["11111111-1111-4111-8111-111111111111"]
		try {
			vi.setSystemTime(1_000)
			const item = event.createItem(
				{
					title: "Dentist appointment",
					description: "Cleaning",
					metadata: { location: "Athens clinic" },
					at: { year: 2026, month: 9, day: 3, hour: 10, timeZone: "Europe/Athens" },
					duration: "PT1H",
				},
				{ calendarId: "work", devicePubkey: "phone-a", automationLineage: lineage },
			)
			vi.setSystemTime(2_000)
			event.updateItem(item.id, { title: "Dental cleaning" }, { calendarId: "work", devicePubkey: "phone-a" })
			vi.setSystemTime(3_000)
			event.deleteItem(item.id, { calendarId: "work", devicePubkey: "phone-a" })

			const events = pendingAutomationEvents(event.db, 3_000).map((entry) => entry.event)
			expect(events.map((entry) => entry.payload.event)).toEqual(["created", "updated", "deleted"])
			expect(events[0]).toMatchObject({
				kind: "calendar",
				occurredAt: 1_000,
				devicePubkey: "phone-a",
				lineageRuleIds: lineage,
				payload: {
					event: "created",
					eventId: item.id,
					calendarId: "work",
					title: "Dentist appointment",
					description: "Cleaning",
					at: { year: 2026, month: 9, day: 3, hour: 10, timeZone: "Europe/Athens" },
					duration: "PT1H",
					location: "Athens clinic",
					source: "android",
				},
			})
			expect(events[2]?.payload.title).toBe("Dental cleaning")
			expect(event.getItem(item.id)).toBeNull()
		} finally {
			event.db.close()
		}
	})

	it("defaults Core-owned events to Clara's calendar and honors explicit metadata calendar ids", () => {
		vi.useFakeTimers()
		vi.setSystemTime(1_000)
		const event = createEventDb(":memory:")
		try {
			event.createItem({ title: "Core event", at: { year: 2026, month: 9, day: 1 } })
			vi.setSystemTime(2_000)
			event.createItem({
				title: "Imported event",
				at: { year: 2026, month: 9, day: 2 },
				metadata: { calendarId: "family" },
			})
			const events = pendingAutomationEvents(event.db, 2_000)
			expect(events.map((entry) => entry.event.payload.calendarId)).toEqual(["clara", "family"])
		} finally {
			event.db.close()
		}
	})

	it("rolls back the calendar mutation when its durable event cannot be committed", () => {
		const event = createEventDb(":memory:")
		try {
			event.db.exec(`
				CREATE TRIGGER reject_calendar_event
				BEFORE INSERT ON automation_event_outbox
				BEGIN
					SELECT RAISE(ABORT, 'outbox unavailable');
				END
			`)
			expect(() =>
				event.createItem({ title: "Never half-commit", at: { year: 2026, month: 9, day: 1 } }),
			).toThrow("outbox unavailable")
			expect(event.queryItems({})).toEqual([])
		} finally {
			event.db.close()
		}
	})

	it("advances reusable recurrence rules without shifting zoned wall time", () => {
		expect(
			nextRecurrenceDateParts(
				{ year: 2026, month: 3, day: 28, hour: 9, minute: 30, timeZone: "Europe/Athens" },
				{ "@type": "RecurrenceRule", frequency: "daily", count: 2 },
			),
		).toEqual({ year: 2026, month: 3, day: 29, hour: 9, minute: 30, timeZone: "Europe/Athens" })
		expect(
			nextRecurrenceDateParts(
				{ year: 2026, month: 3, day: 28, hour: 9, minute: 30 },
				{ "@type": "RecurrenceRule", frequency: "daily", count: 1 },
			),
		).toBeNull()
	})

	it("finds exact adjacent recurring instants with count and DST semantics intact", () => {
		const at = { year: 2026, month: 3, day: 28, hour: 9, minute: 0, timeZone: "Europe/Athens" }
		const recurrence = { "@type": "RecurrenceRule", frequency: "daily", count: 3 }
		const firstEpoch = datePartsToEpochMs(at)
		const second = nextRecurrenceOccurrence(at, recurrence, firstEpoch)
		expect(second).toEqual({
			at: { year: 2026, month: 3, day: 29, hour: 9, minute: 0, timeZone: "Europe/Athens" },
			epochMs: Date.UTC(2026, 2, 29, 6),
		})
		expect(previousRecurrenceOccurrence(at, recurrence, second!.epochMs, true)).toEqual(second)
		expect(nextRecurrenceOccurrence(at, recurrence, second!.epochMs)).toEqual({
			at: { year: 2026, month: 3, day: 30, hour: 9, minute: 0, timeZone: "Europe/Athens" },
			epochMs: Date.UTC(2026, 2, 30, 6),
		})
		expect(nextRecurrenceOccurrence(at, recurrence, Date.UTC(2026, 2, 30, 6))).toBeNull()
	})

	it("omits a recurring wall time skipped by daylight saving when searching around an instant", () => {
		const at = { year: 2026, month: 3, day: 28, hour: 3, minute: 30, timeZone: "Europe/Athens" }
		const recurrence = { "@type": "RecurrenceRule", frequency: "daily", count: 3, skip: "omit" }
		const next = nextRecurrenceOccurrence(at, recurrence, datePartsToEpochMs(at))
		expect(next).toEqual({
			at: { year: 2026, month: 3, day: 30, hour: 3, minute: 30, timeZone: "Europe/Athens" },
			epochMs: Date.UTC(2026, 2, 30, 0, 30),
		})
	})

	it("stores items in the minimal event schema", () => {
		vi.useFakeTimers()
		vi.setSystemTime(1_000)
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
				.prepare(
					"SELECT metadata, at, duration, recurrence, created_at, updated_at FROM event_items WHERE id = 1",
				)
				.get() as {
				metadata: string
				at: string
				duration: string
				recurrence: string
				created_at: number
				updated_at: number
			}
			expect(JSON.parse(row.metadata)).toEqual({ birth_year: 1986 })
			expect(JSON.parse(row.at)).toEqual({ month: 5, day: 24 })
			expect(row.duration).toBe("PT0S")
			expect(JSON.parse(row.recurrence)).toEqual({ "@type": "RecurrenceRule", frequency: "yearly" })
			expect(row.created_at).toBe(1_000)
			expect(row.updated_at).toBe(1_000)

			vi.setSystemTime(2_000)
			event.updateItem(item.id, { title: "John's birthday party" })
			expect(
				event.db.prepare(`SELECT created_at, updated_at FROM event_items WHERE id = ?`).get(item.id),
			).toEqual({ created_at: 1_000, updated_at: 2_000 })
		} finally {
			event.db.close()
			vi.useRealTimers()
		}
	})

	it("backfills durable revision timestamps when opening a legacy event database", () => {
		const dir = mkdtempSync(join(tmpdir(), "clara-event-revision-migration-"))
		const path = join(dir, "events.sqlite")
		try {
			const legacy = new Database(path)
			legacy.exec(`
				CREATE TABLE event_items (
					id INTEGER PRIMARY KEY AUTOINCREMENT,
					title TEXT NOT NULL,
					description TEXT NOT NULL DEFAULT '',
					all_day INTEGER NOT NULL DEFAULT 0,
					metadata JSON NOT NULL DEFAULT '{}',
					at JSON NOT NULL,
					duration TEXT NOT NULL DEFAULT 'PT0S',
					recurrence JSON
				);
				INSERT INTO event_items(title, at) VALUES ('Legacy', '{"year":2026,"month":8,"day":26}');
			`)
			legacy.close()

			const migrated = createEventDb(path)
			const row = migrated.db.prepare(`SELECT created_at, updated_at FROM event_items`).get() as {
				created_at: number
				updated_at: number
			}
			expect(row.created_at).toBeGreaterThan(0)
			expect(row.updated_at).toBe(row.created_at)
			migrated.db.close()
		} finally {
			rmSync(dir, { recursive: true, force: true })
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

	it("bounds dense recurrence expansion and reports truncation", () => {
		const event = createEventDb(":memory:")
		try {
			event.createItem({
				title: "Heartbeat",
				at: { year: 2026, month: 8, day: 27, hour: 9 },
				recurrence: { "@type": "RecurrenceRule", frequency: "secondly" },
			})

			const result = event.queryOccurrences({
				from: { year: 2026, month: 8, day: 27, hour: 9 },
				to: { year: 2026, month: 8, day: 27, hour: 10 },
				limit: 3,
			})

			expect(result.truncated).toBe(true)
			expect(result.occurrences).toHaveLength(3)
			expect(() =>
				event.queryOccurrences({
					from: { year: 2026, month: 8, day: 27 },
					to: { year: 2026, month: 8, day: 28 },
					limit: 0,
				}),
			).toThrow("occurrence limit")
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

	it("expands full recurrence sets and replaces moved or cancelled instances", () => {
		const event = createEventDb(":memory:")
		const daily = { "@type": "RecurrenceRule" as const, frequency: "daily" as const, count: 5 }
		try {
			const master = event.createItem({
				title: "Series",
				at: { year: 2026, month: 8, day: 3, hour: 9, timeZone: "UTC" },
				recurrence: daily,
				metadata: {
					recurrenceSet: {
						"@type": "RecurrenceSet",
						sourceIds: ["android:phone:event:42"],
						rules: [daily],
						additionalDates: [Date.UTC(2026, 7, 10, 9)],
						exclusionRules: [
							{
								"@type": "RecurrenceRule",
								frequency: "weekly",
								byDay: [{ "@type": "NDay", day: "we" }],
							},
						],
						excludedDates: [Date.UTC(2026, 7, 4, 9)],
						cancelled: false,
					},
				},
			})
			event.createItem({
				title: "Moved instance",
				at: { year: 2026, month: 8, day: 8, hour: 11, timeZone: "UTC" },
				metadata: {
					recurrenceSet: {
						"@type": "RecurrenceSet",
						sourceIds: ["android:phone:event:43"],
						rules: [],
						additionalDates: [],
						exclusionRules: [],
						excludedDates: [],
						exceptionOf: "android:phone:event:42",
						originalStart: Date.UTC(2026, 7, 6, 9),
						cancelled: false,
					},
				},
			})
			event.createItem({
				title: "Cancelled instance",
				at: { year: 2026, month: 8, day: 7, hour: 9, timeZone: "UTC" },
				metadata: {
					recurrenceSet: {
						"@type": "RecurrenceSet",
						sourceIds: ["android:phone:event:44"],
						rules: [],
						additionalDates: [],
						exclusionRules: [],
						excludedDates: [],
						exceptionOf: "android:phone:event:42",
						originalStart: Date.UTC(2026, 7, 7, 9),
						cancelled: true,
					},
				},
			})

			const occurrences = event.listOccurrences({
				from: { year: 2026, month: 8, day: 3 },
				to: { year: 2026, month: 8, day: 11 },
			})
			expect(occurrences.map(({ title, at }) => ({ title, at }))).toEqual([
				{ title: "Series", at: { year: 2026, month: 8, day: 3, hour: 9, timeZone: "UTC" } },
				{ title: "Moved instance", at: { year: 2026, month: 8, day: 8, hour: 11, timeZone: "UTC" } },
				{ title: "Series", at: { year: 2026, month: 8, day: 10, hour: 9, timeZone: "UTC" } },
			])
			expect(occurrences.find((occurrence) => occurrence.title === "Moved instance")?.recurring).toBe(true)

			event.updateItem(master.id, {
				recurrence: { "@type": "RecurrenceRule", frequency: "daily", count: 2 },
			})
			const changed = event.listOccurrences({
				from: { year: 2026, month: 8, day: 3 },
				to: { year: 2026, month: 8, day: 11 },
			})
			expect(changed.map(({ title, at }) => ({ title, day: at.day }))).toEqual([
				{ title: "Series", day: 3 },
				{ title: "Series", day: 4 },
				{ title: "Moved instance", day: 8 },
			])
		} finally {
			event.db.close()
		}
	})

	it("applies recurrence-set dates as exact instants across daylight-saving changes", () => {
		const event = createEventDb(":memory:")
		const daily = { "@type": "RecurrenceRule" as const, frequency: "daily" as const, count: 3 }
		try {
			event.createItem({
				title: "Athens series",
				at: { year: 2026, month: 3, day: 28, hour: 9, timeZone: "Europe/Athens" },
				recurrence: daily,
				metadata: {
					recurrenceSet: {
						"@type": "RecurrenceSet",
						sourceIds: ["android:phone:event:50"],
						rules: [daily],
						additionalDates: [Date.UTC(2026, 2, 31, 6)],
						exclusionRules: [],
						excludedDates: [Date.UTC(2026, 2, 29, 6)],
						cancelled: false,
					},
				},
			})

			const occurrences = event.listOccurrences({
				from: { year: 2026, month: 3, day: 28 },
				to: { year: 2026, month: 4, day: 1 },
			})
			expect(occurrences.map((occurrence) => occurrence.at)).toEqual([
				{ year: 2026, month: 3, day: 28, hour: 9, timeZone: "Europe/Athens" },
				{ year: 2026, month: 3, day: 30, hour: 9, timeZone: "Europe/Athens" },
				{ year: 2026, month: 3, day: 31, hour: 9, timeZone: "Europe/Athens" },
			])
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
