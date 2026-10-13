import { afterEach, beforeEach, describe, expect, it } from "vitest"
import type { Database as DatabaseType } from "better-sqlite3"
import { createUserStateDb } from "$lib/server/core/user-db"
import {
	configurePhoneCalendars,
	linkPhoneCalendarEntity,
	listPhoneCalendarLinks,
	listPhoneCalendars,
	purgePhoneCalendarsForDevice,
} from "./store"

const PHONE_A = "phone-a"
const PHONE_B = "phone-b"

function calendar(id: string, selected = true, writable = true): Record<string, unknown> {
	return {
		provider_calendar_id: id,
		account_name: "user-1@example.invalid",
		account_type: "com.google",
		owner_account: "user-1@example.invalid",
		display_name: id === "10" ? "Personal" : "Birthdays",
		color: -12_345,
		access_level: writable ? 700 : 200,
		is_primary: id === "10",
		time_zone: "Europe/Athens",
		writable,
		selected,
	}
}

describe("phone calendar registry and links", () => {
	let db: DatabaseType

	beforeEach(() => {
		db = createUserStateDb(":memory:").db
	})

	afterEach(() => db.close())

	it("reconciles each phone's provider calendars without destroying unavailable linkage targets", () => {
		configurePhoneCalendars(PHONE_A, [calendar("10"), calendar("20", false, false)], 1_000, db)
		configurePhoneCalendars(PHONE_B, [calendar("99")], 1_001, db)
		linkPhoneCalendarEntity(
			{ devicePubkey: PHONE_A, providerCalendarId: "10", entityType: "event", entityId: 7 },
			1_100,
			db,
		)

		configurePhoneCalendars(PHONE_A, [calendar("20", true, false)], 2_000, db)

		expect(listPhoneCalendars(PHONE_A, db)).toEqual([
			expect.objectContaining({ provider_calendar_id: "20", selected: true, available: true, writable: false }),
			expect.objectContaining({ provider_calendar_id: "10", selected: false, available: false }),
		])
		expect(listPhoneCalendarLinks(PHONE_A, db)).toHaveLength(1)
		expect(listPhoneCalendars(PHONE_B, db)).toEqual([
			expect.objectContaining({ provider_calendar_id: "99", selected: true, available: true }),
		])
	})

	it("uses stable links and enforces explicit selection and provider writability", () => {
		configurePhoneCalendars(
			PHONE_A,
			[calendar("10"), calendar("20", true, false), calendar("30", false)],
			1_000,
			db,
		)
		const linked = linkPhoneCalendarEntity(
			{ devicePubkey: PHONE_A, providerCalendarId: "10", entityType: "event", entityId: 7 },
			1_100,
			db,
		)
		expect(linked).toMatchObject({ ownership: "linked", state: "pending_create", provider_event_id: null })
		expect(
			linkPhoneCalendarEntity(
				{ devicePubkey: PHONE_A, providerCalendarId: "10", entityType: "event", entityId: 7 },
				1_200,
				db,
			).id,
		).toBe(linked.id)
		expect(() =>
			linkPhoneCalendarEntity(
				{ devicePubkey: PHONE_A, providerCalendarId: "20", entityType: "event", entityId: 8 },
				1_200,
				db,
			),
		).toThrow("calendar_not_writable")
		expect(
			linkPhoneCalendarEntity(
				{
					devicePubkey: PHONE_A,
					providerCalendarId: "20",
					providerEventId: "provider-8",
					entityType: "event",
					entityId: 8,
					ownership: "device_only",
				},
				1_200,
				db,
			),
		).toMatchObject({ ownership: "device_only", state: "active" })
		expect(() =>
			linkPhoneCalendarEntity(
				{ devicePubkey: PHONE_A, providerCalendarId: "30", entityType: "event", entityId: 9 },
				1_200,
				db,
			),
		).toThrow("calendar_not_selected")
	})

	it("rejects duplicate provider identities and isolates device purge", () => {
		expect(() => configurePhoneCalendars(PHONE_A, [calendar("10"), calendar("10")], 1_000, db)).toThrow(
			"calendar_provider_id_duplicate",
		)
		configurePhoneCalendars(PHONE_A, [calendar("10")], 1_000, db)
		configurePhoneCalendars(PHONE_B, [calendar("10")], 1_000, db)
		linkPhoneCalendarEntity(
			{ devicePubkey: PHONE_A, providerCalendarId: "10", entityType: "event", entityId: 1 },
			1_100,
			db,
		)
		purgePhoneCalendarsForDevice(PHONE_A, db)
		expect(listPhoneCalendars(PHONE_A, db)).toEqual([])
		expect(listPhoneCalendarLinks(PHONE_A, db)).toEqual([])
		expect(listPhoneCalendars(PHONE_B, db)).toHaveLength(1)
	})

	it("never converts a Clara todo into an Android provider event", () => {
		configurePhoneCalendars(PHONE_A, [calendar("10")], 1_000, db)
		expect(() =>
			linkPhoneCalendarEntity(
				{ devicePubkey: PHONE_A, providerCalendarId: "10", entityType: "todo", entityId: 1 },
				1_100,
				db,
			),
		).toThrow("calendar_todo_provider_projection_disabled")
		expect(listPhoneCalendarLinks(PHONE_A, db)).toEqual([])
	})
})
