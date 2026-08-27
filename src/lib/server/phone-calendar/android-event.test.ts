import { describe, expect, it } from "vitest"
import {
	androidRecurrenceDates,
	androidRRuleToClara,
	claraEventToPhoneCalendarEvent,
	claraRecurrenceToAndroid,
	mergePhoneCalendarEvents,
	normalizePhoneCalendarEvent,
	phoneCalendarEventToClaraInput,
} from "./android-event"

function phoneEvent(overrides: Record<string, unknown> = {}) {
	return normalizePhoneCalendarEvent({
		schema_version: 1,
		provider_event_id: "42",
		title: "Planning",
		description: "Notes",
		location: "Office",
		all_day: false,
		dtstart: Date.UTC(2026, 7, 27, 7),
		dtend: Date.UTC(2026, 7, 27, 8),
		duration: null,
		event_time_zone: "Europe/Athens",
		end_time_zone: "Europe/Athens",
		rrule: "FREQ=WEEKLY;INTERVAL=2;BYDAY=MO,WE;COUNT=6",
		rdate: null,
		exrule: null,
		exdate: "20260907T070000Z",
		availability: 0,
		access_level: 700,
		status: 1,
		organizer: "user-1@example.invalid",
		guests_can_modify: false,
		guests_can_invite_others: true,
		guests_can_see_guests: true,
		original_id: null,
		original_sync_id: null,
		original_instance_time: null,
		original_all_day: null,
		custom_app_package: "com.google.android.calendar",
		custom_app_uri: "https://calendar.google.com/event?eid=42",
		conference_uri: "https://meet.google.com/abc-defg-hij",
		event_color: -123,
		attendees: [
			{
				name: "Alex",
				email: "alex@example.com",
				status: 1,
				relationship: 1,
				type: 1,
				identity: null,
				identity_namespace: null,
			},
		],
		reminders: [{ minutes: 15, method: 1 }],
		extended: { provider_blob: "preserved" },
		...overrides,
	})
}

describe("Android calendar event conversion", () => {
	it("preserves provider fields while exposing native Clara event semantics", () => {
		const phone = phoneEvent()
		const clara = phoneCalendarEventToClaraInput(phone)
		expect(clara.at).toMatchObject({ year: 2026, month: 8, day: 27, hour: 10, timeZone: "Europe/Athens" })
		expect(clara.duration).toBe("PT1H")
		expect(clara.recurrence).toMatchObject({ frequency: "weekly", interval: 2, count: 6 })
		expect(clara.metadata.androidCalendar).toEqual(phone)
		expect(clara.metadata.provenance).toEqual({ source: "android_calendar", untrusted: true })
	})

	it("round trips attendees reminders recurrence conferencing and provider extension data", () => {
		const phone = phoneEvent({
			reminders: [
				{ minutes: 15, method: 1 },
				{ minutes: 60, method: 2 },
			],
		})
		const input = phoneCalendarEventToClaraInput(phone)
		const roundTrip = claraEventToPhoneCalendarEvent({ id: 1, ...input }, phone)
		expect(roundTrip.attendees).toEqual(phone.attendees)
		expect(roundTrip.reminders).toEqual(phone.reminders)
		expect(roundTrip.conference_uri).toBe(phone.conference_uri)
		expect(roundTrip.extended).toEqual(phone.extended)
		expect(roundTrip.rrule).toBe(phone.rrule)
		expect(roundTrip.exdate).toBe(phone.exdate)
	})

	it("distinguishes preserving changing and explicitly clearing provider reminders", () => {
		const phone = phoneEvent({
			reminders: [
				{ minutes: 15, method: 1 },
				{ minutes: 60, method: 2 },
			],
		})
		const input = phoneCalendarEventToClaraInput(phone)
		const unchanged = claraEventToPhoneCalendarEvent({ id: 1, ...input, title: "Renamed" }, phone)
		expect(unchanged.reminders).toEqual(phone.reminders)

		const changed = claraEventToPhoneCalendarEvent(
			{ id: 1, ...input, metadata: { ...input.metadata, reminderMinutesBefore: 30 } },
			phone,
		)
		expect(changed.reminders).toEqual([{ minutes: 30, method: 1 }])

		const cleared = claraEventToPhoneCalendarEvent(
			{
				id: 1,
				...input,
				metadata: { ...input.metadata, reminderMinutesBefore: undefined, calendarRemindersDisabled: true },
			},
			phone,
		)
		expect(cleared.reminders).toEqual([])
		const confirmed = phoneCalendarEventToClaraInput(cleared, { id: 1, ...input })
		expect(confirmed.metadata.calendarRemindersDisabled).toBeUndefined()
	})

	it("clears stale recurrence exceptions when Clara deliberately changes the recurrence rule", () => {
		const phone = phoneEvent({ rdate: "20260910T070000Z", exrule: "FREQ=MONTHLY", exdate: "20260907T070000Z" })
		const input = phoneCalendarEventToClaraInput(phone)
		const changed = claraEventToPhoneCalendarEvent(
			{
				id: 1,
				...input,
				recurrence: { "@type": "RecurrenceRule", frequency: "daily", count: 2 },
			},
			phone,
		)
		expect(changed.rrule).toBe("FREQ=DAILY;COUNT=2")
		expect(changed.rdate).toBeNull()
		expect(changed.exrule).toBeNull()
		expect(changed.exdate).toBeNull()
	})

	it("can explicitly end an Android RDATE-only series", () => {
		const phone = phoneEvent({ rrule: null, rdate: "20260910T070000Z", exdate: "20260907T070000Z" })
		const input = phoneCalendarEventToClaraInput(phone)
		const changed = claraEventToPhoneCalendarEvent(
			{
				id: 1,
				...input,
				metadata: { ...input.metadata, recurrenceSetDisabled: true },
			},
			phone,
		)
		expect(changed.rrule).toBeNull()
		expect(changed.rdate).toBeNull()
		expect(changed.exdate).toBeNull()
		const confirmed = phoneCalendarEventToClaraInput(changed, { id: 1, ...input })
		expect(confirmed.metadata.recurrenceSetDisabled).toBeUndefined()
	})

	it("normalizes Android recurrence sets and detached exception identity", () => {
		const phone = phoneEvent({
			provider_event_id: "77",
			sync_id: "server-master",
			rrule: "FREQ=DAILY;COUNT=3\nFREQ=WEEKLY;BYDAY=FR;COUNT=2",
			rdate: "Europe/Athens;20260830T100000\n20260831T070000Z",
			exrule: "FREQ=WEEKLY;BYDAY=WE",
			exdate: "20260901T070000Z",
			original_id: "42",
			original_instance_time: Date.UTC(2026, 7, 29, 7),
			status: 2,
		})
		const input = phoneCalendarEventToClaraInput(phone, undefined, "android:phone-a")
		expect(input.metadata.recurrenceSet).toEqual({
			"@type": "RecurrenceSet",
			sourceIds: ["android:phone-a:event:77", "android:phone-a:sync:server-master"],
			rules: [
				{ "@type": "RecurrenceRule", frequency: "daily", count: 3 },
				{
					"@type": "RecurrenceRule",
					frequency: "weekly",
					byDay: [{ "@type": "NDay", day: "fr" }],
					count: 2,
				},
			],
			additionalDates: [Date.UTC(2026, 7, 30, 7), Date.UTC(2026, 7, 31, 7)],
			exclusionRules: [
				{
					"@type": "RecurrenceRule",
					frequency: "weekly",
					byDay: [{ "@type": "NDay", day: "we" }],
				},
			],
			excludedDates: [Date.UTC(2026, 8, 1, 7)],
			exceptionOf: "android:phone-a:event:42",
			originalStart: Date.UTC(2026, 7, 29, 7),
			cancelled: true,
		})
	})

	it("parses CalendarProvider recurrence dates with explicit and UTC zones", () => {
		expect(androidRecurrenceDates("Europe/Athens;20260328T090000,20260329T090000\n20260330T060000Z")).toEqual([
			Date.UTC(2026, 2, 28, 7),
			Date.UTC(2026, 2, 29, 6),
			Date.UTC(2026, 2, 30, 6),
		])
	})

	it("converts the supported recurrence vocabulary in both directions", () => {
		const parsed = androidRRuleToClara("FREQ=MONTHLY;BYDAY=-1FR;BYMONTH=1,6;BYSETPOS=1;UNTIL=20261231T215900Z")
		expect(parsed).toMatchObject({
			frequency: "monthly",
			byDay: [{ "@type": "NDay", day: "fr", nthOfPeriod: -1 }],
			byMonth: ["1", "6"],
			bySetPosition: [1],
			until: "2026-12-31T21:59:00",
		})
		expect(claraRecurrenceToAndroid(parsed)).toContain("BYDAY=-1FR")
	})

	it("uses Android's exclusive UTC end for a one-day Clara all-day event", () => {
		const result = claraEventToPhoneCalendarEvent(
			{
				id: 1,
				title: "Holiday",
				description: "",
				allDay: true,
				metadata: {},
				at: { year: 2026, month: 8, day: 27, timeZone: "Europe/Athens" },
				duration: "PT0S",
				recurrence: null,
			},
			null,
		)
		expect(result.dtstart).toBe(Date.UTC(2026, 7, 27))
		expect(result.dtend).toBe(Date.UTC(2026, 7, 28))
	})

	it("three-way merges independent changes and reports same-field conflicts", () => {
		const base = phoneEvent()
		const android = phoneEvent({ location: "Cafe" })
		const clara = phoneEvent({ description: "Changed in Clara" })
		const merged = mergePhoneCalendarEvents(base, android, clara)
		expect(merged.conflictingFields).toEqual([])
		expect(merged.merged).toMatchObject({ location: "Cafe", description: "Changed in Clara" })

		const conflict = mergePhoneCalendarEvents(
			base,
			phoneEvent({ title: "Device title" }),
			phoneEvent({ title: "Clara title" }),
		)
		expect(conflict.merged).toBeNull()
		expect(conflict.conflictingFields).toEqual(["title"])
	})

	it("rejects malformed and oversized provider records", () => {
		expect(() => phoneEvent({ provider_event_id: "" })).toThrow("calendar_provider_event_id_required")
		expect(() => phoneEvent({ attendees: Array.from({ length: 501 }, () => ({})) })).toThrow(
			"calendar_event_attendees_invalid",
		)
		expect(() => phoneEvent({ dtend: 1 })).toThrow("calendar_event_range_invalid")
	})
})
