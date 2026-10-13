import { afterEach, beforeEach, describe, expect, it } from "vitest"
import type { Database as DatabaseType } from "better-sqlite3"
import { createUserStateDb } from "$lib/server/core/user-db"
import { pendingAutomationEvents } from "$lib/server/automations/event-outbox"
import { createEventDb, type EventHandle } from "$lib/server/events/store"
import { configurePhoneCalendars } from "./store"
import {
	completePhoneCalendarWrite,
	demotePhoneCalendarLink,
	detachPhoneCalendarLink,
	linkClaraEventToPhoneCalendar,
	movePhoneCalendarLink,
	phoneCalendarLinksForSync,
	promotePhoneCalendarLink,
	purgePhoneCalendarData,
	removePhoneCalendarEvent,
	resolvePhoneCalendarConflict,
	upsertPhoneCalendarEvent,
} from "./sync"

const PHONE = "phone-a"

function descriptor(writable = true) {
	return {
		provider_calendar_id: "10",
		account_name: "user-1@example.invalid",
		account_type: "com.google",
		owner_account: "user-1@example.invalid",
		display_name: "Personal",
		color: null,
		access_level: writable ? 700 : 200,
		is_primary: true,
		time_zone: "Europe/Athens",
		writable,
		selected: true,
	}
}

function phoneEvent(overrides: Record<string, unknown> = {}) {
	return {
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
		rrule: null,
		rdate: null,
		exrule: null,
		exdate: null,
		availability: 0,
		access_level: 700,
		status: 1,
		organizer: null,
		guests_can_modify: false,
		guests_can_invite_others: true,
		guests_can_see_guests: true,
		original_id: null,
		original_sync_id: null,
		original_instance_time: null,
		original_all_day: null,
		custom_app_package: null,
		custom_app_uri: null,
		conference_uri: null,
		event_color: null,
		attendees: [],
		reminders: [{ minutes: 15, method: 1 }],
		extended: {},
		...overrides,
	}
}

describe("bidirectional phone calendar links", () => {
	let db: DatabaseType
	let events: EventHandle

	beforeEach(() => {
		db = createUserStateDb(":memory:").db
		events = createEventDb(":memory:")
		configurePhoneCalendars(PHONE, [descriptor()], 1_000, db)
	})

	afterEach(() => {
		db.close()
		events.db.close()
	})

	it("imports device events once with stable device-only ownership", () => {
		const first = upsertPhoneCalendarEvent(
			{ devicePubkey: PHONE, providerCalendarId: "10", event: phoneEvent() },
			2_000,
			db,
			events,
		)
		const second = upsertPhoneCalendarEvent(
			{ devicePubkey: PHONE, providerCalendarId: "10", event: phoneEvent() },
			3_000,
			db,
			events,
		)
		expect(second.id).toBe(first.id)
		expect(second).toMatchObject({ ownership: "device_only", state: "active", provider_event_id: "42" })
		expect(events.queryItems({})).toHaveLength(1)
		expect(events.getItem(first.entity_id)).toMatchObject({ title: "Planning", duration: "PT1H" })
		expect(pendingAutomationEvents(events.db, Date.now()).map((entry) => entry.event)).toMatchObject([
			{
				kind: "calendar",
				devicePubkey: PHONE,
				payload: { event: "created", eventId: first.entity_id, calendarId: "10", source: "android" },
			},
		])
	})

	it("deletes Android-only imports and linkage metadata without deleting linked Clara events", () => {
		const imported = upsertPhoneCalendarEvent(
			{ devicePubkey: PHONE, providerCalendarId: "10", event: phoneEvent({ provider_event_id: "imported" }) },
			2_000,
			db,
			events,
		)
		const promoted = upsertPhoneCalendarEvent(
			{ devicePubkey: PHONE, providerCalendarId: "10", event: phoneEvent({ provider_event_id: "promoted" }) },
			2_100,
			db,
			events,
		)
		promotePhoneCalendarLink({ devicePubkey: PHONE, linkId: promoted.id }, 2_200, db)
		const clara = events.createItem({ title: "Clara event", at: { year: 2026, month: 8, day: 27 }, allDay: true })
		linkClaraEventToPhoneCalendar(
			{ devicePubkey: PHONE, providerCalendarId: "10", eventId: clara.id },
			2_300,
			db,
			events,
		)

		expect(purgePhoneCalendarData({ scope: "all" }, PHONE, db, events)).toEqual({
			calendars: 1,
			links: 3,
			importedEvents: 1,
			preservedEvents: 2,
		})
		expect(events.getItem(imported.entity_id)).toBeNull()
		expect(events.getItem(promoted.entity_id)?.title).toBe("Planning")
		expect(events.getItem(clara.id)?.title).toBe("Clara event")
		expect(phoneCalendarLinksForSync(PHONE, db, events)).toEqual([])
		expect(() => purgePhoneCalendarData({ scope: "links" }, PHONE, db, events)).toThrow(
			"calendar_purge_scope_invalid",
		)
	})

	it("imports detached recurrence exceptions without duplicating their original instances", () => {
		upsertPhoneCalendarEvent(
			{
				devicePubkey: PHONE,
				providerCalendarId: "10",
				event: phoneEvent({ rrule: "FREQ=DAILY;COUNT=3" }),
			},
			2_000,
			db,
			events,
		)
		upsertPhoneCalendarEvent(
			{
				devicePubkey: PHONE,
				providerCalendarId: "10",
				event: phoneEvent({
					provider_event_id: "43",
					title: "Moved planning",
					dtstart: Date.UTC(2026, 7, 30, 9),
					dtend: Date.UTC(2026, 7, 30, 10),
					rrule: null,
					original_id: "42",
					original_instance_time: Date.UTC(2026, 7, 28, 7),
				}),
			},
			3_000,
			db,
			events,
		)

		const occurrences = events.listOccurrences({
			from: { year: 2026, month: 8, day: 27 },
			to: { year: 2026, month: 8, day: 31 },
		})
		expect(occurrences.map(({ title, at }) => ({ title, day: at.day, hour: at.hour }))).toEqual([
			{ title: "Planning", day: 27, hour: 10 },
			{ title: "Planning", day: 29, hour: 10 },
			{ title: "Moved planning", day: 30, hour: 12 },
		])
	})

	it("tracks a provider event moved between explicitly selected calendars by stable event id", () => {
		configurePhoneCalendars(
			PHONE,
			[descriptor(), { ...descriptor(), provider_calendar_id: "20", display_name: "Work" }],
			1_500,
			db,
		)
		const first = upsertPhoneCalendarEvent(
			{ devicePubkey: PHONE, providerCalendarId: "10", event: phoneEvent() },
			2_000,
			db,
			events,
		)
		const moved = upsertPhoneCalendarEvent(
			{ devicePubkey: PHONE, providerCalendarId: "20", event: phoneEvent() },
			3_000,
			db,
			events,
		)
		expect(moved).toMatchObject({ id: first.id, provider_calendar_id: "20", provider_event_id: "42" })
		expect(events.queryItems({})).toHaveLength(1)
		expect(
			removePhoneCalendarEvent(
				{ devicePubkey: PHONE, providerCalendarId: "10", providerEventId: "42" },
				4_000,
				db,
				events,
			),
		).toEqual({ removed: false, conflict: false })
	})

	it("tracks Android edits and refuses to silently overwrite a device-only event edited in Clara", () => {
		const preciseTiming = {
			dtstart: Date.UTC(2026, 7, 27, 7) + 789,
			dtend: Date.UTC(2026, 7, 27, 8) + 789,
		}
		const link = upsertPhoneCalendarEvent(
			{ devicePubkey: PHONE, providerCalendarId: "10", event: phoneEvent(preciseTiming) },
			2_000,
			db,
			events,
		)
		const updated = upsertPhoneCalendarEvent(
			{
				devicePubkey: PHONE,
				providerCalendarId: "10",
				event: phoneEvent({ ...preciseTiming, location: "Cafe" }),
			},
			3_000,
			db,
			events,
		)
		expect(updated.state).toBe("active")
		expect(events.getItem(link.entity_id)?.metadata.location).toBe("Cafe")
		events.updateItem(link.entity_id, { title: "Changed in Clara" })
		const conflict = upsertPhoneCalendarEvent(
			{
				devicePubkey: PHONE,
				providerCalendarId: "10",
				event: phoneEvent({ ...preciseTiming, location: "Home" }),
			},
			4_000,
			db,
			events,
		)
		expect(conflict.state).toBe("conflict")
		expect(conflict.conflict_json).toContain("device_only_changed_in_clara")
	})

	it("promotes a device event and three-way merges independent concurrent edits", () => {
		const imported = upsertPhoneCalendarEvent(
			{ devicePubkey: PHONE, providerCalendarId: "10", event: phoneEvent() },
			2_000,
			db,
			events,
		)
		promotePhoneCalendarLink({ devicePubkey: PHONE, linkId: imported.id }, 2_100, db)
		events.updateItem(imported.entity_id, { description: "Changed in Clara" })
		const merged = upsertPhoneCalendarEvent(
			{ devicePubkey: PHONE, providerCalendarId: "10", event: phoneEvent({ location: "Cafe" }) },
			3_000,
			db,
			events,
		)
		expect(merged.state).toBe("pending_update")
		expect(events.getItem(imported.entity_id)).toMatchObject({ description: "Changed in Clara" })
		expect(events.getItem(imported.entity_id)?.metadata.location).toBe("Cafe")
		expect(phoneCalendarLinksForSync(PHONE, db, events)[0]).toMatchObject({
			state: "pending_update",
			desired_event: { description: "Changed in Clara", location: "Cafe" },
		})
	})

	it("surfaces same-field conflicts and supports preserving both versions", () => {
		const imported = upsertPhoneCalendarEvent(
			{ devicePubkey: PHONE, providerCalendarId: "10", event: phoneEvent() },
			2_000,
			db,
			events,
		)
		promotePhoneCalendarLink({ devicePubkey: PHONE, linkId: imported.id }, 2_100, db)
		events.updateItem(imported.entity_id, { title: "Clara title" })
		const conflicted = upsertPhoneCalendarEvent(
			{ devicePubkey: PHONE, providerCalendarId: "10", event: phoneEvent({ title: "Android title" }) },
			3_000,
			db,
			events,
		)
		expect(conflicted.state).toBe("conflict")
		expect(conflicted.conflict_json).toContain('"fields":["title"]')

		const resolved = resolvePhoneCalendarConflict(
			{ devicePubkey: PHONE, linkId: imported.id, resolution: "duplicate" },
			4_000,
			db,
			events,
		)
		expect(resolved.link.state).toBe("active")
		expect(events.getItem(imported.entity_id)?.title).toBe("Android title")
		expect(events.getItem(resolved.duplicateEventId!)?.title).toBe("Clara title")
	})

	it("creates and completes a provider link for an existing Clara event", () => {
		const event = events.createItem({ title: "Clara", at: { year: 2026, month: 8, day: 27 }, allDay: true })
		const link = linkClaraEventToPhoneCalendar(
			{ devicePubkey: PHONE, providerCalendarId: "10", eventId: event.id },
			2_000,
			db,
			events,
		)
		const pending = phoneCalendarLinksForSync(PHONE, db, events)[0]
		expect(pending).toMatchObject({ state: "pending_create" })
		expect(
			completePhoneCalendarWrite(
				{
					devicePubkey: PHONE,
					linkId: link.id,
					action: "create",
					event: { ...pending.desired_event, provider_event_id: "42" },
				},
				3_000,
				db,
				events,
			),
		).toBe(true)
		expect(phoneCalendarLinksForSync(PHONE, db, events)[0]).toMatchObject({
			state: "active",
			provider_event_id: "42",
		})
	})

	it("moves linked provider events only after Android confirms the target calendar", () => {
		configurePhoneCalendars(
			PHONE,
			[descriptor(), { ...descriptor(), provider_calendar_id: "20", display_name: "Work" }],
			1_500,
			db,
		)
		const imported = upsertPhoneCalendarEvent(
			{ devicePubkey: PHONE, providerCalendarId: "10", event: phoneEvent() },
			2_000,
			db,
			events,
		)
		promotePhoneCalendarLink({ devicePubkey: PHONE, linkId: imported.id }, 2_100, db)

		const moving = movePhoneCalendarLink(
			{ devicePubkey: PHONE, linkId: imported.id, providerCalendarId: "20" },
			3_000,
			db,
		)
		expect(moving).toMatchObject({
			provider_calendar_id: "20",
			android_calendar_id: "10",
			state: "pending_update",
		})
		expect(phoneCalendarLinksForSync(PHONE, db, events)[0]).toMatchObject({ state: "pending_update" })

		expect(
			completePhoneCalendarWrite(
				{ devicePubkey: PHONE, linkId: imported.id, action: "update", event: phoneEvent() },
				4_000,
				db,
				events,
			),
		).toBe(true)
		expect(phoneCalendarLinksForSync(PHONE, db, events)[0]).toMatchObject({
			provider_calendar_id: "20",
			android_calendar_id: "20",
			state: "active",
		})
	})

	it("can hand an unchanged linked event back to Android ownership", () => {
		const imported = upsertPhoneCalendarEvent(
			{ devicePubkey: PHONE, providerCalendarId: "10", event: phoneEvent() },
			2_000,
			db,
			events,
		)
		promotePhoneCalendarLink({ devicePubkey: PHONE, linkId: imported.id }, 2_100, db)

		const demoted = demotePhoneCalendarLink({ devicePubkey: PHONE, linkId: imported.id }, 3_000, db, events)

		expect(demoted).toMatchObject({ ownership: "device_only", state: "active" })
		events.updateItem(imported.entity_id, { title: "Changed only in Clara" })
		expect(
			upsertPhoneCalendarEvent(
				{ devicePubkey: PHONE, providerCalendarId: "10", event: phoneEvent({ location: "Cafe" }) },
				4_000,
				db,
				events,
			).conflict_json,
		).toContain("device_only_changed_in_clara")
	})

	it("refuses to demote a link while Clara still has an unapplied change", () => {
		const imported = upsertPhoneCalendarEvent(
			{ devicePubkey: PHONE, providerCalendarId: "10", event: phoneEvent() },
			2_000,
			db,
			events,
		)
		promotePhoneCalendarLink({ devicePubkey: PHONE, linkId: imported.id }, 2_100, db)
		events.updateItem(imported.entity_id, { title: "Not on Android yet" })

		expect(() => demotePhoneCalendarLink({ devicePubkey: PHONE, linkId: imported.id }, 3_000, db, events)).toThrow(
			"calendar_link_has_pending_clara_changes",
		)
	})

	it("detaches by deleting only the Android copy and retaining the Clara event", () => {
		const imported = upsertPhoneCalendarEvent(
			{ devicePubkey: PHONE, providerCalendarId: "10", event: phoneEvent() },
			2_000,
			db,
			events,
		)
		promotePhoneCalendarLink({ devicePubkey: PHONE, linkId: imported.id }, 2_100, db)
		events.updateItem(imported.entity_id, { title: "Clara-only planning" })

		const detaching = detachPhoneCalendarLink({ devicePubkey: PHONE, linkId: imported.id }, 3_000, db)
		expect(detaching).toMatchObject({ state: "pending_delete" })
		expect(phoneCalendarLinksForSync(PHONE, db, events)[0]).toMatchObject({
			state: "pending_delete",
			desired_event: null,
		})
		expect(
			completePhoneCalendarWrite(
				{ devicePubkey: PHONE, linkId: imported.id, action: "delete" },
				4_000,
				db,
				events,
			),
		).toBe(true)
		expect(phoneCalendarLinksForSync(PHONE, db, events)).toEqual([])
		expect(events.getItem(imported.entity_id)?.title).toBe("Clara-only planning")
		expect(
			completePhoneCalendarWrite(
				{ devicePubkey: PHONE, linkId: imported.id, action: "delete" },
				5_000,
				db,
				events,
			),
		).toBe(false)
	})

	it("does not detach a Clara event before its Android copy has been created", () => {
		const event = events.createItem({ title: "Clara", at: { year: 2026, month: 8, day: 27 }, allDay: true })
		const pending = linkClaraEventToPhoneCalendar(
			{ devicePubkey: PHONE, providerCalendarId: "10", eventId: event.id },
			2_000,
			db,
			events,
		)

		expect(() => detachPhoneCalendarLink({ devicePubkey: PHONE, linkId: pending.id }, 3_000, db)).toThrow(
			"calendar_link_not_synchronized",
		)
	})

	it("rejects a stale provider delete result outside an explicit detach", () => {
		const imported = upsertPhoneCalendarEvent(
			{ devicePubkey: PHONE, providerCalendarId: "10", event: phoneEvent() },
			2_000,
			db,
			events,
		)
		promotePhoneCalendarLink({ devicePubkey: PHONE, linkId: imported.id }, 2_100, db)

		expect(() =>
			completePhoneCalendarWrite(
				{ devicePubkey: PHONE, linkId: imported.id, action: "delete" },
				3_000,
				db,
				events,
			),
		).toThrow("calendar_delete_result_stale")
	})

	it("accepts an externally completed detach without deleting the Clara event", () => {
		const imported = upsertPhoneCalendarEvent(
			{ devicePubkey: PHONE, providerCalendarId: "10", event: phoneEvent() },
			2_000,
			db,
			events,
		)
		detachPhoneCalendarLink({ devicePubkey: PHONE, linkId: imported.id }, 3_000, db)

		expect(
			removePhoneCalendarEvent(
				{ devicePubkey: PHONE, providerCalendarId: "10", providerEventId: "42" },
				4_000,
				db,
				events,
			),
		).toEqual({ removed: true, conflict: false })
		expect(events.getItem(imported.entity_id)).not.toBeNull()
	})

	it("can keep Android after a provider move failure without retrying the failed target", () => {
		configurePhoneCalendars(
			PHONE,
			[descriptor(), { ...descriptor(), provider_calendar_id: "20", display_name: "Work" }],
			1_500,
			db,
		)
		const imported = upsertPhoneCalendarEvent(
			{ devicePubkey: PHONE, providerCalendarId: "10", event: phoneEvent() },
			2_000,
			db,
			events,
		)
		promotePhoneCalendarLink({ devicePubkey: PHONE, linkId: imported.id }, 2_100, db)
		movePhoneCalendarLink({ devicePubkey: PHONE, linkId: imported.id, providerCalendarId: "20" }, 3_000, db)
		completePhoneCalendarWrite(
			{ devicePubkey: PHONE, linkId: imported.id, action: "update", success: false, error: "move rejected" },
			4_000,
			db,
			events,
		)

		const resolved = resolvePhoneCalendarConflict(
			{ devicePubkey: PHONE, linkId: imported.id, resolution: "android" },
			5_000,
			db,
			events,
		)
		expect(resolved.link).toMatchObject({ provider_calendar_id: "10", android_calendar_id: "10", state: "active" })
	})

	it("surfaces concurrent calendar moves without overwriting either target", () => {
		configurePhoneCalendars(
			PHONE,
			[
				descriptor(),
				{ ...descriptor(), provider_calendar_id: "20", display_name: "Work" },
				{ ...descriptor(), provider_calendar_id: "30", display_name: "Shared" },
			],
			1_500,
			db,
		)
		const imported = upsertPhoneCalendarEvent(
			{ devicePubkey: PHONE, providerCalendarId: "10", event: phoneEvent() },
			2_000,
			db,
			events,
		)
		promotePhoneCalendarLink({ devicePubkey: PHONE, linkId: imported.id }, 2_100, db)
		movePhoneCalendarLink({ devicePubkey: PHONE, linkId: imported.id, providerCalendarId: "20" }, 3_000, db)

		const conflict = upsertPhoneCalendarEvent(
			{ devicePubkey: PHONE, providerCalendarId: "30", event: phoneEvent() },
			4_000,
			db,
			events,
		)
		expect(conflict).toMatchObject({
			provider_calendar_id: "20",
			android_calendar_id: "30",
			state: "conflict",
		})
		expect(conflict.conflict_json).toContain('"fields":["provider_calendar_id"]')

		const resolved = resolvePhoneCalendarConflict(
			{ devicePubkey: PHONE, linkId: imported.id, resolution: "android" },
			5_000,
			db,
			events,
		)
		expect(resolved.link).toMatchObject({ provider_calendar_id: "30", android_calendar_id: "30", state: "active" })
	})

	it("makes provider write failures visible and durable", () => {
		const event = events.createItem({ title: "Clara", at: { year: 2026, month: 8, day: 27 }, allDay: true })
		const link = linkClaraEventToPhoneCalendar(
			{ devicePubkey: PHONE, providerCalendarId: "10", eventId: event.id },
			2_000,
			db,
			events,
		)
		expect(
			completePhoneCalendarWrite(
				{
					devicePubkey: PHONE,
					linkId: link.id,
					action: "create",
					success: false,
					error: "Provider account is read-only",
				},
				3_000,
				db,
				events,
			),
		).toBe(true)
		const failed = phoneCalendarLinksForSync(PHONE, db, events)[0]
		expect(failed.state).toBe("conflict")
		expect(failed.conflict_json).toContain("Provider account is read-only")
	})

	it("propagates safe device deletion but conflicts with unsynchronized Clara edits", () => {
		const imported = upsertPhoneCalendarEvent(
			{ devicePubkey: PHONE, providerCalendarId: "10", event: phoneEvent() },
			2_000,
			db,
			events,
		)
		promotePhoneCalendarLink({ devicePubkey: PHONE, linkId: imported.id }, 2_100, db)
		events.updateItem(imported.entity_id, { title: "Unsynced" })
		expect(
			removePhoneCalendarEvent(
				{ devicePubkey: PHONE, providerCalendarId: "10", providerEventId: "42" },
				3_000,
				db,
				events,
			),
		).toEqual({ removed: false, conflict: true })
		expect(events.getItem(imported.entity_id)?.title).toBe("Unsynced")

		resolvePhoneCalendarConflict(
			{ devicePubkey: PHONE, linkId: imported.id, resolution: "android" },
			4_000,
			db,
			events,
		)
		expect(events.getItem(imported.entity_id)).toBeNull()
		expect(
			removePhoneCalendarEvent(
				{ devicePubkey: PHONE, providerCalendarId: "10", providerEventId: "42" },
				5_000,
				db,
				events,
			),
		).toEqual({ removed: false, conflict: false })
	})
})
