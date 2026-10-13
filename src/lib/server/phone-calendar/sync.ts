import type { Database as DatabaseType } from "better-sqlite3"
import { getUserStateHandle } from "$lib/server/core/user-db"
import type { EventHandle, EventItem } from "$lib/server/events/store"
import { getEventHandle } from "$lib/server/events/store"
import {
	claraEventEtag,
	claraEventToPhoneCalendarEvent,
	mergePhoneCalendarEvents,
	normalizePhoneCalendarEvent,
	phoneCalendarEventEtag,
	phoneCalendarEventToClaraInput,
	type PhoneCalendarEvent,
} from "./android-event"
import { linkPhoneCalendarEntity, listPhoneCalendarLinks, type PhoneCalendarLink } from "./store"

export interface PhoneCalendarSyncLink extends PhoneCalendarLink {
	desired_event: PhoneCalendarEvent | null
	blocked_reason: string | null
}

interface CalendarAccessRow {
	available: number
	selected: number
	writable: number
}

export function upsertPhoneCalendarEvent(
	args: { devicePubkey: string; providerCalendarId: string; event: unknown },
	now = Date.now(),
	userDb: DatabaseType = getUserStateHandle().db,
	events: EventHandle = getEventHandle(),
): PhoneCalendarLink {
	const device = requiredText(args.devicePubkey, "device_pubkey", 1_024)
	const calendarId = requiredText(args.providerCalendarId, "calendar_provider_id", 256)
	selectedCalendar(device, calendarId, userDb)
	const incoming = normalizePhoneCalendarEvent(args.event)
	const incomingEtag = phoneCalendarEventEtag(incoming)
	let existing = findProviderLink(device, incoming.provider_event_id, userDb)
	let calendarMoveConflict = false

	if (!existing) {
		const created = events.createItem(phoneCalendarEventToClaraInput(incoming, undefined, `android:${device}`), {
			calendarId,
			devicePubkey: device,
		})
		try {
			const link = linkPhoneCalendarEntity(
				{
					devicePubkey: device,
					providerCalendarId: calendarId,
					providerEventId: incoming.provider_event_id,
					entityType: "event",
					entityId: created.id,
					ownership: "device_only",
				},
				now,
				userDb,
			)
			return updateLink(
				link.id,
				{
					state: "active",
					androidEtag: incomingEtag,
					claraEtag: claraEventEtag(created),
					baseJson: JSON.stringify(incoming),
					conflictJson: null,
				},
				now,
				userDb,
			)
		} catch (error) {
			events.deleteItem(created.id, { calendarId, devicePubkey: device })
			throw error
		}
	}

	if (existing.provider_calendar_id !== calendarId) {
		if (existing.ownership === "linked") selectedWritableCalendar(device, calendarId, userDb)
		const claraMovePending =
			existing.ownership === "linked" &&
			existing.android_calendar_id !== null &&
			existing.provider_calendar_id !== existing.android_calendar_id
		calendarMoveConflict = claraMovePending && calendarId !== existing.provider_calendar_id
		existing = claraMovePending
			? updateLink(existing.id, { androidCalendarId: calendarId }, now, userDb)
			: updateLink(existing.id, { providerCalendarId: calendarId, androidCalendarId: calendarId }, now, userDb)
	} else if (existing.android_calendar_id !== calendarId) {
		existing = updateLink(existing.id, { androidCalendarId: calendarId }, now, userDb)
	}
	if (existing.entity_type !== "event") throw new Error("calendar_provider_event_entity_invalid")
	const current = events.getItem(existing.entity_id)
	if (!current) return conflict(existing, "clara_event_missing", null, incoming, null, now, userDb)
	const base = parseBase(existing)
	if (!base) return conflict(existing, "calendar_sync_base_missing", null, incoming, current, now, userDb)
	const currentClara = claraEventToPhoneCalendarEvent(current, base, incoming.provider_event_id)
	const androidChanged = phoneCalendarEventEtag(incoming) !== phoneCalendarEventEtag(base)
	const claraChanged = phoneCalendarEventEtag(currentClara) !== phoneCalendarEventEtag(base)
	if (calendarMoveConflict) {
		return conflict(existing, "concurrent_calendar_move", base, incoming, current, now, userDb, [
			"provider_calendar_id",
		])
	}

	if (existing.state === "conflict" && existing.conflict_json) {
		return updateLink(existing.id, { androidEtag: incomingEtag, claraEtag: claraEventEtag(current) }, now, userDb)
	}

	if (existing.ownership === "device_only") {
		if (claraChanged)
			return conflict(existing, "device_only_changed_in_clara", base, incoming, current, now, userDb)
		if (androidChanged) {
			const updated = events.updateItem(
				current.id,
				phoneCalendarEventToClaraInput(incoming, current, `android:${device}`),
				{ calendarId, devicePubkey: device },
			)!
			return synchronized(existing, incoming, incomingEtag, updated, now, userDb)
		}
		return synchronized(existing, base, incomingEtag, current, now, userDb)
	}

	if (!androidChanged && !claraChanged) return synchronized(existing, base, incomingEtag, current, now, userDb)
	if (androidChanged && !claraChanged) {
		const updated = events.updateItem(
			current.id,
			phoneCalendarEventToClaraInput(incoming, current, `android:${device}`),
			{ calendarId, devicePubkey: device },
		)!
		return synchronized(existing, incoming, incomingEtag, updated, now, userDb)
	}
	if (!androidChanged && claraChanged) {
		return updateLink(
			existing.id,
			{
				state: "pending_update",
				androidEtag: incomingEtag,
				claraEtag: claraEventEtag(current),
				conflictJson: null,
			},
			now,
			userDb,
		)
	}

	const merge = mergePhoneCalendarEvents(base, incoming, currentClara)
	if (!merge.merged) {
		return conflict(existing, "concurrent_edit", base, incoming, current, now, userDb, merge.conflictingFields)
	}
	const mergedItem = events.updateItem(
		current.id,
		phoneCalendarEventToClaraInput(merge.merged, current, `android:${device}`),
		{ calendarId, devicePubkey: device },
	)!
	if (phoneCalendarEventEtag(merge.merged) === incomingEtag) {
		return synchronized(existing, incoming, incomingEtag, mergedItem, now, userDb)
	}
	return updateLink(
		existing.id,
		{
			state: "pending_update",
			androidEtag: incomingEtag,
			claraEtag: claraEventEtag(mergedItem),
			conflictJson: null,
		},
		now,
		userDb,
	)
}

export function removePhoneCalendarEvent(
	args: { devicePubkey: string; providerCalendarId: string; providerEventId: string },
	now = Date.now(),
	userDb: DatabaseType = getUserStateHandle().db,
	events: EventHandle = getEventHandle(),
): { removed: boolean; conflict: boolean } {
	const device = requiredText(args.devicePubkey, "device_pubkey", 1_024)
	const calendarId = requiredText(args.providerCalendarId, "calendar_provider_id", 256)
	const providerEventId = requiredText(args.providerEventId, "calendar_provider_event_id", 256)
	const link = findProviderLink(device, providerEventId, userDb)
	if (!link) return { removed: false, conflict: false }
	if (link.provider_calendar_id !== calendarId) return { removed: false, conflict: false }
	const current = link.entity_type === "event" ? events.getItem(link.entity_id) : null
	if (link.state === "pending_delete" && current) {
		userDb.prepare(`DELETE FROM phone_calendar_links WHERE id = ? AND device_pubkey = ?`).run(link.id, device)
		return { removed: true, conflict: false }
	}
	if (link.ownership === "linked" && current) {
		const base = parseBase(link)
		if (
			base &&
			phoneCalendarEventEtag(claraEventToPhoneCalendarEvent(current, base, providerEventId)) !==
				phoneCalendarEventEtag(base)
		) {
			conflict(link, "deleted_on_android_changed_in_clara", base, null, current, now, userDb)
			return { removed: false, conflict: true }
		}
	}
	userDb.prepare(`DELETE FROM phone_calendar_links WHERE id = ? AND device_pubkey = ?`).run(link.id, device)
	if (current) events.deleteItem(current.id, { calendarId, devicePubkey: device })
	return { removed: true, conflict: false }
}

export function linkClaraEventToPhoneCalendar(
	args: { devicePubkey: string; providerCalendarId: string; eventId: number },
	now = Date.now(),
	userDb: DatabaseType = getUserStateHandle().db,
	events: EventHandle = getEventHandle(),
): PhoneCalendarLink {
	if (!events.getItem(requiredId(args.eventId))) throw new Error("event_not_found")
	selectedWritableCalendar(args.devicePubkey, args.providerCalendarId, userDb)
	return linkPhoneCalendarEntity(
		{
			devicePubkey: args.devicePubkey,
			providerCalendarId: args.providerCalendarId,
			entityType: "event",
			entityId: args.eventId,
			ownership: "linked",
		},
		now,
		userDb,
	)
}

export function promotePhoneCalendarLink(
	args: { devicePubkey: string; linkId: string },
	now = Date.now(),
	userDb: DatabaseType = getUserStateHandle().db,
): PhoneCalendarLink {
	const link = findLink(args.devicePubkey, args.linkId, userDb)
	selectedWritableCalendar(link.device_pubkey, link.provider_calendar_id, userDb)
	return updateLink(link.id, { ownership: "linked", conflictJson: null }, now, userDb)
}

export function movePhoneCalendarLink(
	args: { devicePubkey: string; linkId: string; providerCalendarId: string },
	now = Date.now(),
	userDb: DatabaseType = getUserStateHandle().db,
): PhoneCalendarLink {
	const link = findLink(args.devicePubkey, args.linkId, userDb)
	if (link.ownership !== "linked") throw new Error("calendar_link_not_bidirectional")
	selectedWritableCalendar(link.device_pubkey, args.providerCalendarId, userDb)
	if (link.provider_calendar_id === args.providerCalendarId) return link
	return updateLink(
		link.id,
		{ providerCalendarId: args.providerCalendarId, state: "pending_update", conflictJson: null },
		now,
		userDb,
	)
}

/** Stop writing Clara changes to Android while retaining the mirrored event on both sides. */
export function demotePhoneCalendarLink(
	args: { devicePubkey: string; linkId: string },
	now = Date.now(),
	userDb: DatabaseType = getUserStateHandle().db,
	events: EventHandle = getEventHandle(),
): PhoneCalendarLink {
	const link = findLink(args.devicePubkey, args.linkId, userDb)
	if (link.ownership !== "linked") throw new Error("calendar_link_not_bidirectional")
	selectedCalendar(link.device_pubkey, link.provider_calendar_id, userDb)
	const base = parseBase(link)
	const current = link.entity_type === "event" ? events.getItem(link.entity_id) : null
	if (!base || !current || !link.provider_event_id) throw new Error("calendar_link_not_synchronized")
	const desired = claraEventToPhoneCalendarEvent(current, base, link.provider_event_id)
	if (phoneCalendarEventEtag(desired) !== phoneCalendarEventEtag(base)) {
		throw new Error("calendar_link_has_pending_clara_changes")
	}
	return updateLink(link.id, { ownership: "device_only", state: "active", conflictJson: null }, now, userDb)
}

/** Delete the Android copy, then remove the stable link while retaining Clara's event. */
export function detachPhoneCalendarLink(
	args: { devicePubkey: string; linkId: string },
	now = Date.now(),
	userDb: DatabaseType = getUserStateHandle().db,
): PhoneCalendarLink {
	const link = findLink(args.devicePubkey, args.linkId, userDb)
	if (link.entity_type !== "event") throw new Error("calendar_link_entity_unsupported")
	if (link.state === "conflict") throw new Error("calendar_link_conflicted")
	if (!link.provider_event_id) throw new Error("calendar_link_not_synchronized")
	selectedWritableCalendar(link.device_pubkey, link.provider_calendar_id, userDb)
	return updateLink(link.id, { state: "pending_delete", conflictJson: null }, now, userDb)
}

export function completePhoneCalendarWrite(
	args: {
		devicePubkey: string
		linkId: string
		action: "create" | "update" | "delete"
		success?: boolean
		error?: string
		event?: unknown
	},
	now = Date.now(),
	userDb: DatabaseType = getUserStateHandle().db,
	events: EventHandle = getEventHandle(),
): boolean {
	const link = findOptionalLink(args.devicePubkey, args.linkId, userDb)
	if (!link) {
		if (args.action === "delete") return false
		throw new Error("calendar_link_not_found")
	}
	if (args.success === false) {
		updateLink(
			link.id,
			{
				state: "conflict",
				conflictJson: JSON.stringify({
					reason: "phone_calendar_write_failed",
					action: args.action,
					error: optionalText(args.error, 2_000) ?? "Android calendar provider rejected the change",
				}),
			},
			now,
			userDb,
		)
		return true
	}
	if (args.action === "delete") {
		if (events.getItem(link.entity_id) && link.state !== "pending_delete") {
			throw new Error("calendar_delete_result_stale")
		}
		return (
			userDb
				.prepare(`DELETE FROM phone_calendar_links WHERE id = ? AND device_pubkey = ?`)
				.run(link.id, link.device_pubkey).changes === 1
		)
	}
	const event = normalizePhoneCalendarEvent(args.event)
	const duplicate = findProviderLink(link.device_pubkey, event.provider_event_id, userDb)
	if (duplicate && duplicate.id !== link.id) throw new Error("calendar_provider_event_already_linked")
	const current = events.getItem(link.entity_id)
	if (!current) throw new Error("event_not_found")
	updateLink(
		link.id,
		{
			androidCalendarId: link.provider_calendar_id,
			providerEventId: event.provider_event_id,
			state: "active",
			androidEtag: phoneCalendarEventEtag(event),
			claraEtag: claraEventEtag(current),
			baseJson: JSON.stringify(event),
			conflictJson: null,
		},
		now,
		userDb,
	)
	return true
}

export function resolvePhoneCalendarConflict(
	args: { devicePubkey: string; linkId: string; resolution: "android" | "clara" | "duplicate" },
	now = Date.now(),
	userDb: DatabaseType = getUserStateHandle().db,
	events: EventHandle = getEventHandle(),
): { link: PhoneCalendarLink; duplicateEventId?: number } {
	const link = findLink(args.devicePubkey, args.linkId, userDb)
	if (link.state !== "conflict" || !link.conflict_json) throw new Error("calendar_conflict_not_found")
	const details = JSON.parse(link.conflict_json) as Record<string, unknown>
	const android =
		details.android === null
			? null
			: details.android === undefined
				? parseBase(link)
				: normalizePhoneCalendarEvent(details.android)
	const current = events.getItem(link.entity_id)
	if (!current) throw new Error("event_not_found")
	if (args.resolution === "clara") {
		return { link: updateLink(link.id, { state: "pending_update", conflictJson: null }, now, userDb) }
	}
	let duplicateEventId: number | undefined
	if (args.resolution === "duplicate") {
		duplicateEventId = events.createItem(current, { calendarId: "clara", devicePubkey: link.device_pubkey }).id
	}
	if (!android) {
		userDb
			.prepare(`DELETE FROM phone_calendar_links WHERE id = ? AND device_pubkey = ?`)
			.run(link.id, link.device_pubkey)
		events.deleteItem(current.id, {
			calendarId: link.provider_calendar_id,
			devicePubkey: link.device_pubkey,
		})
		return {
			link: { ...link, state: "active", conflict_json: null },
			...(duplicateEventId === undefined ? {} : { duplicateEventId }),
		}
	}
	const target =
		link.android_calendar_id && link.provider_calendar_id !== link.android_calendar_id
			? updateLink(link.id, { providerCalendarId: link.android_calendar_id }, now, userDb)
			: link
	const updated = events.updateItem(
		current.id,
		phoneCalendarEventToClaraInput(android, current, `android:${link.device_pubkey}`),
		{ calendarId: target.provider_calendar_id, devicePubkey: link.device_pubkey },
	)!
	return {
		link: synchronized(target, android, phoneCalendarEventEtag(android), updated, now, userDb),
		...(duplicateEventId === undefined ? {} : { duplicateEventId }),
	}
}

export function phoneCalendarLinksForSync(
	devicePubkey: string,
	userDb: DatabaseType = getUserStateHandle().db,
	events: EventHandle = getEventHandle(),
): PhoneCalendarSyncLink[] {
	const calendars = new Map(
		(
			userDb
				.prepare(
					`SELECT provider_calendar_id, available, selected, writable FROM phone_calendars WHERE device_pubkey = ?`,
				)
				.all(devicePubkey) as (CalendarAccessRow & { provider_calendar_id: string })[]
		).map((row) => [row.provider_calendar_id, row]),
	)
	return listPhoneCalendarLinks(devicePubkey, userDb).map((link) => {
		const calendar = calendars.get(link.provider_calendar_id)
		const current = link.entity_type === "event" ? events.getItem(link.entity_id) : null
		let state = link.state
		let conflictJson = link.conflict_json
		let desired: PhoneCalendarEvent | null = null
		let blockedReason: string | null = null
		if (calendar?.available !== 1 || calendar.selected !== 1) blockedReason = "calendar_unavailable"
		else if (link.ownership === "linked" && calendar.writable !== 1) blockedReason = "calendar_read_only"

		if (link.state === "pending_delete") {
			state = "pending_delete"
		} else if (!current) {
			state = link.ownership === "linked" ? "pending_delete" : "conflict"
			if (link.ownership === "device_only") conflictJson = JSON.stringify({ reason: "clara_event_missing" })
		} else if (link.ownership === "linked") {
			const base = parseBase(link)
			desired = claraEventToPhoneCalendarEvent(current, base, link.provider_event_id ?? "pending")
			if (link.state !== "conflict") {
				state =
					link.provider_event_id === null
						? "pending_create"
						: link.android_calendar_id !== link.provider_calendar_id ||
							  !base ||
							  phoneCalendarEventEtag(desired) !== phoneCalendarEventEtag(base)
							? "pending_update"
							: "active"
			}
		}
		return {
			...link,
			state,
			conflict_json: conflictJson,
			desired_event: desired,
			blocked_reason: blockedReason,
		}
	})
}

/**
 * Explicit category deletion. Android-provider rows are never touched: this
 * removes Clara's provider registry and stable links, deletes only event rows
 * still owned as device-only imports, and converts linked rows into ordinary
 * Clara events by preserving them after their link is removed.
 */
export function purgePhoneCalendarData(
	payload: Record<string, unknown>,
	devicePubkey: string,
	userDb: DatabaseType = getUserStateHandle().db,
	events: EventHandle = getEventHandle(),
): { calendars: number; links: number; importedEvents: number; preservedEvents: number } {
	if (payload.scope !== "all") throw new Error("calendar_purge_scope_invalid")
	const device = requiredText(devicePubkey, "device_pubkey", 1_024)
	const links = listPhoneCalendarLinks(device, userDb)
	let importedEvents = 0
	let preservedEvents = 0
	for (const link of links) {
		if (link.entity_type !== "event") continue
		if (link.ownership === "device_only") {
			if (
				events.deleteItem(link.entity_id, {
					calendarId: link.provider_calendar_id,
					devicePubkey: device,
				})
			) {
				importedEvents += 1
			}
		} else if (events.getItem(link.entity_id)) {
			preservedEvents += 1
		}
	}
	const removed = userDb.transaction(() => ({
		links: userDb.prepare(`DELETE FROM phone_calendar_links WHERE device_pubkey = ?`).run(device).changes,
		calendars: userDb.prepare(`DELETE FROM phone_calendars WHERE device_pubkey = ?`).run(device).changes,
	}))()
	return { calendars: removed.calendars, links: removed.links, importedEvents, preservedEvents }
}

function synchronized(
	link: PhoneCalendarLink,
	event: PhoneCalendarEvent,
	androidEtag: string,
	current: EventItem,
	now: number,
	db: DatabaseType,
): PhoneCalendarLink {
	return updateLink(
		link.id,
		{
			state: "active",
			androidEtag,
			claraEtag: claraEventEtag(current),
			baseJson: JSON.stringify(event),
			conflictJson: null,
		},
		now,
		db,
	)
}

function conflict(
	link: PhoneCalendarLink,
	reason: string,
	base: PhoneCalendarEvent | null,
	android: PhoneCalendarEvent | null,
	clara: EventItem | null,
	now: number,
	db: DatabaseType,
	fields: string[] = [],
): PhoneCalendarLink {
	return updateLink(
		link.id,
		{
			state: "conflict",
			androidEtag: android ? phoneCalendarEventEtag(android) : link.android_etag,
			claraEtag: clara ? claraEventEtag(clara) : link.clara_etag,
			conflictJson: JSON.stringify({ reason, fields, base, android }),
		},
		now,
		db,
	)
}

function parseBase(link: PhoneCalendarLink): PhoneCalendarEvent | null {
	if (!link.base_json) return null
	return normalizePhoneCalendarEvent(JSON.parse(link.base_json) as unknown)
}

function findProviderLink(devicePubkey: string, providerEventId: string, db: DatabaseType): PhoneCalendarLink | null {
	return (
		(db
			.prepare(`SELECT * FROM phone_calendar_links WHERE device_pubkey = ? AND provider_event_id = ?`)
			.get(devicePubkey, providerEventId) as PhoneCalendarLink | undefined) ?? null
	)
}

function findLink(devicePubkey: string, linkId: string, db: DatabaseType): PhoneCalendarLink {
	const link = findOptionalLink(devicePubkey, linkId, db)
	if (!link) throw new Error("calendar_link_not_found")
	return link
}

function findOptionalLink(devicePubkey: string, linkId: string, db: DatabaseType): PhoneCalendarLink | null {
	return (
		(db
			.prepare(`SELECT * FROM phone_calendar_links WHERE device_pubkey = ? AND id = ?`)
			.get(requiredText(devicePubkey, "device_pubkey", 1_024), requiredText(linkId, "calendar_link_id", 256)) as
			| PhoneCalendarLink
			| undefined) ?? null
	)
}

function selectedCalendar(devicePubkey: string, providerCalendarId: string, db: DatabaseType): CalendarAccessRow {
	const calendar = db
		.prepare(
			`SELECT available, selected, writable FROM phone_calendars WHERE device_pubkey = ? AND provider_calendar_id = ?`,
		)
		.get(devicePubkey, providerCalendarId) as CalendarAccessRow | undefined
	if (calendar?.available !== 1 || calendar.selected !== 1) throw new Error("calendar_not_selected")
	return calendar
}

function selectedWritableCalendar(
	devicePubkey: string,
	providerCalendarId: string,
	db: DatabaseType,
): CalendarAccessRow {
	const calendar = selectedCalendar(devicePubkey, providerCalendarId, db)
	if (calendar.writable !== 1) throw new Error("calendar_not_writable")
	return calendar
}

interface LinkUpdate {
	providerCalendarId?: string
	androidCalendarId?: string | null
	providerEventId?: string | null
	ownership?: "device_only" | "linked"
	state?: PhoneCalendarLink["state"]
	androidEtag?: string | null
	claraEtag?: string | null
	baseJson?: string | null
	conflictJson?: string | null
}

function updateLink(id: string, patch: LinkUpdate, now: number, db: DatabaseType): PhoneCalendarLink {
	const current = db.prepare(`SELECT * FROM phone_calendar_links WHERE id = ?`).get(id) as
		| PhoneCalendarLink
		| undefined
	if (!current) throw new Error("calendar_link_not_found")
	db.prepare(
		`UPDATE phone_calendar_links SET
		 provider_calendar_id = ?, android_calendar_id = ?, provider_event_id = ?, ownership = ?, state = ?, android_etag = ?, clara_etag = ?,
		 base_json = ?, conflict_json = ?, updated_at = ? WHERE id = ?`,
	).run(
		patch.providerCalendarId ?? current.provider_calendar_id,
		patch.androidCalendarId === undefined ? current.android_calendar_id : patch.androidCalendarId,
		patch.providerEventId === undefined ? current.provider_event_id : patch.providerEventId,
		patch.ownership ?? current.ownership,
		patch.state ?? current.state,
		patch.androidEtag === undefined ? current.android_etag : patch.androidEtag,
		patch.claraEtag === undefined ? current.clara_etag : patch.claraEtag,
		patch.baseJson === undefined ? current.base_json : patch.baseJson,
		patch.conflictJson === undefined ? current.conflict_json : patch.conflictJson,
		now,
		id,
	)
	return db.prepare(`SELECT * FROM phone_calendar_links WHERE id = ?`).get(id) as PhoneCalendarLink
}

function requiredText(value: unknown, field: string, max: number): string {
	if (typeof value !== "string" || !value.trim()) throw new Error(`${field}_required`)
	const result = value.trim()
	if (result.length > max) throw new Error(`${field}_too_large`)
	return result
}

function optionalText(value: unknown, max: number): string | null {
	if (typeof value !== "string") return null
	return value.trim().slice(0, max) || null
}

function requiredId(value: unknown): number {
	if (!Number.isSafeInteger(value) || (value as number) < 1) throw new Error("event_id_invalid")
	return value as number
}
