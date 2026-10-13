import { randomUUID } from "node:crypto"
import type { Database as DatabaseType } from "better-sqlite3"
import { getUserStateHandle } from "$lib/server/core/user-db"

export type PhoneCalendarOwnership = "device_only" | "linked"
export type PhoneCalendarLinkState = "active" | "pending_create" | "pending_update" | "pending_delete" | "conflict"

export interface PhoneCalendarDescriptor {
	provider_calendar_id: string
	account_name: string | null
	account_type: string | null
	owner_account: string | null
	display_name: string
	color: number | null
	access_level: number
	is_primary: boolean
	time_zone: string | null
	writable: boolean
	selected: boolean
}

export interface StoredPhoneCalendar extends PhoneCalendarDescriptor {
	device_pubkey: string
	available: boolean
	updated_at: number
}

export interface PhoneCalendarLink {
	id: string
	device_pubkey: string
	provider_calendar_id: string
	android_calendar_id: string | null
	provider_event_id: string | null
	entity_type: "event" | "todo"
	entity_id: number
	ownership: PhoneCalendarOwnership
	state: PhoneCalendarLinkState
	android_etag: string | null
	clara_etag: string | null
	base_json: string | null
	conflict_json: string | null
	created_at: number
	updated_at: number
}

interface CalendarRow {
	device_pubkey: string
	provider_calendar_id: string
	account_name: string | null
	account_type: string | null
	owner_account: string | null
	display_name: string
	color: number | null
	access_level: number
	is_primary: number
	time_zone: string | null
	writable: number
	selected: number
	available: number
	updated_at: number
}

const MAX_CALENDARS = 250
const MAX_DEVICE_KEY = 1_024
const MAX_PROVIDER_ID = 256
const MAX_LABEL = 500
const MAX_ACCOUNT = 500
const MAX_TIME_ZONE = 200

function bounded(value: unknown, field: string, max: number, required = false): string | null {
	if (value === null || value === undefined) {
		if (required) throw new Error(`${field}_required`)
		return null
	}
	if (typeof value !== "string") throw new Error(`${field}_invalid`)
	const trimmed = value.trim()
	if (!trimmed) {
		if (required) throw new Error(`${field}_required`)
		return null
	}
	if (trimmed.length > max) throw new Error(`${field}_too_large`)
	return trimmed
}

function deviceKey(value: string): string {
	return bounded(value, "device_pubkey", MAX_DEVICE_KEY, true)!
}

function descriptor(value: Record<string, unknown>): PhoneCalendarDescriptor {
	const access = value.access_level
	if (!Number.isSafeInteger(access) || (access as number) < 0 || (access as number) > 1_000) {
		throw new Error("calendar_access_level_invalid")
	}
	const color = value.color
	if (color !== null && color !== undefined && !Number.isSafeInteger(color)) {
		throw new Error("calendar_color_invalid")
	}
	return {
		provider_calendar_id: bounded(value.provider_calendar_id, "calendar_provider_id", MAX_PROVIDER_ID, true)!,
		account_name: bounded(value.account_name, "calendar_account_name", MAX_ACCOUNT),
		account_type: bounded(value.account_type, "calendar_account_type", MAX_ACCOUNT),
		owner_account: bounded(value.owner_account, "calendar_owner_account", MAX_ACCOUNT),
		display_name: bounded(value.display_name, "calendar_display_name", MAX_LABEL, true)!,
		color: typeof color === "number" ? color : null,
		access_level: access as number,
		is_primary: value.is_primary === true,
		time_zone: bounded(value.time_zone, "calendar_time_zone", MAX_TIME_ZONE),
		writable: value.writable === true && (access as number) >= 500,
		selected: value.selected === true,
	}
}

function mapCalendar(row: CalendarRow): StoredPhoneCalendar {
	return {
		device_pubkey: row.device_pubkey,
		provider_calendar_id: row.provider_calendar_id,
		account_name: row.account_name,
		account_type: row.account_type,
		owner_account: row.owner_account,
		display_name: row.display_name,
		color: row.color,
		access_level: row.access_level,
		is_primary: row.is_primary === 1,
		time_zone: row.time_zone,
		writable: row.writable === 1,
		selected: row.selected === 1,
		available: row.available === 1,
		updated_at: row.updated_at,
	}
}

export function configurePhoneCalendars(
	devicePubkey: string,
	values: Record<string, unknown>[],
	now = Date.now(),
	db: DatabaseType = getUserStateHandle().db,
): StoredPhoneCalendar[] {
	const target = deviceKey(devicePubkey)
	if (!Array.isArray(values) || values.length > MAX_CALENDARS) throw new Error("calendar_list_invalid")
	const calendars = values.map(descriptor)
	if (new Set(calendars.map((calendar) => calendar.provider_calendar_id)).size !== calendars.length) {
		throw new Error("calendar_provider_id_duplicate")
	}
	const upsert = db.prepare(`
		INSERT INTO phone_calendars
		(device_pubkey, provider_calendar_id, account_name, account_type, owner_account, display_name,
		 color, access_level, is_primary, time_zone, writable, selected, available, updated_at)
		VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?)
		ON CONFLICT(device_pubkey, provider_calendar_id) DO UPDATE SET
		 account_name = excluded.account_name,
		 account_type = excluded.account_type,
		 owner_account = excluded.owner_account,
		 display_name = excluded.display_name,
		 color = excluded.color,
		 access_level = excluded.access_level,
		 is_primary = excluded.is_primary,
		 time_zone = excluded.time_zone,
		 writable = excluded.writable,
		 selected = excluded.selected,
		 available = 1,
		 updated_at = excluded.updated_at
	`)
	const transaction = db.transaction(() => {
		db.prepare(
			`UPDATE phone_calendars SET selected = 0, available = 0, updated_at = ? WHERE device_pubkey = ?`,
		).run(now, target)
		for (const calendar of calendars) {
			upsert.run(
				target,
				calendar.provider_calendar_id,
				calendar.account_name,
				calendar.account_type,
				calendar.owner_account,
				calendar.display_name,
				calendar.color,
				calendar.access_level,
				calendar.is_primary ? 1 : 0,
				calendar.time_zone,
				calendar.writable ? 1 : 0,
				calendar.selected ? 1 : 0,
				now,
			)
		}
	})
	transaction()
	return listPhoneCalendars(target, db)
}

export function listPhoneCalendars(
	devicePubkey: string,
	db: DatabaseType = getUserStateHandle().db,
): StoredPhoneCalendar[] {
	const target = deviceKey(devicePubkey)
	return (
		db
			.prepare(
				`SELECT * FROM phone_calendars WHERE device_pubkey = ? ORDER BY available DESC, display_name, provider_calendar_id`,
			)
			.all(target) as CalendarRow[]
	).map(mapCalendar)
}

export function linkPhoneCalendarEntity(
	args: {
		devicePubkey: string
		providerCalendarId: string
		entityType: "event" | "todo"
		entityId: number
		ownership?: PhoneCalendarOwnership
		providerEventId?: string
	},
	now = Date.now(),
	db: DatabaseType = getUserStateHandle().db,
): PhoneCalendarLink {
	const target = deviceKey(args.devicePubkey)
	const calendarId = bounded(args.providerCalendarId, "calendar_provider_id", MAX_PROVIDER_ID, true)!
	if (args.entityType !== "event" && args.entityType !== "todo") throw new Error("calendar_entity_type_invalid")
	// Dated todos are projected directly into Clara's calendar surfaces. They
	// are never converted into Android provider events, because that would
	// create a second mutable record with no faithful completion/dependency
	// semantics. Keep the database union for safe handling of legacy rows, but
	// reject every new provider link at this boundary.
	if (args.entityType === "todo") throw new Error("calendar_todo_provider_projection_disabled")
	if (!Number.isSafeInteger(args.entityId) || args.entityId < 1) throw new Error("calendar_entity_id_invalid")
	const ownership = args.ownership ?? "linked"
	if (ownership !== "device_only" && ownership !== "linked") throw new Error("calendar_ownership_invalid")
	const providerEventId = bounded(args.providerEventId, "calendar_provider_event_id", MAX_PROVIDER_ID)
	const calendar = db
		.prepare(`SELECT * FROM phone_calendars WHERE device_pubkey = ? AND provider_calendar_id = ?`)
		.get(target, calendarId) as CalendarRow | undefined
	if (calendar?.available !== 1 || calendar.selected !== 1) throw new Error("calendar_not_selected")
	if (ownership === "linked" && calendar.writable !== 1) throw new Error("calendar_not_writable")

	const existing = db
		.prepare(`SELECT * FROM phone_calendar_links WHERE device_pubkey = ? AND entity_type = ? AND entity_id = ?`)
		.get(target, args.entityType, args.entityId) as PhoneCalendarLink | undefined
	if (existing) {
		if (
			existing.provider_calendar_id !== calendarId ||
			existing.ownership !== ownership ||
			existing.provider_event_id !== providerEventId
		) {
			throw new Error("calendar_entity_already_linked")
		}
		return existing
	}

	const link: PhoneCalendarLink = {
		id: randomUUID(),
		device_pubkey: target,
		provider_calendar_id: calendarId,
		android_calendar_id: providerEventId ? calendarId : null,
		provider_event_id: providerEventId,
		entity_type: args.entityType,
		entity_id: args.entityId,
		ownership,
		state: providerEventId ? "active" : "pending_create",
		android_etag: null,
		clara_etag: null,
		base_json: null,
		conflict_json: null,
		created_at: now,
		updated_at: now,
	}
	db.prepare(
		`
		INSERT INTO phone_calendar_links
		(id, device_pubkey, provider_calendar_id, android_calendar_id, provider_event_id, entity_type, entity_id, ownership, state,
		 android_etag, clara_etag, base_json, conflict_json, created_at, updated_at)
		VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL, NULL, ?, ?)
	`,
	).run(
		link.id,
		link.device_pubkey,
		link.provider_calendar_id,
		link.android_calendar_id,
		link.provider_event_id,
		link.entity_type,
		link.entity_id,
		link.ownership,
		link.state,
		link.created_at,
		link.updated_at,
	)
	return link
}

export function listPhoneCalendarLinks(
	devicePubkey: string,
	db: DatabaseType = getUserStateHandle().db,
): PhoneCalendarLink[] {
	const target = deviceKey(devicePubkey)
	return db
		.prepare(`SELECT * FROM phone_calendar_links WHERE device_pubkey = ? ORDER BY created_at, id`)
		.all(target) as PhoneCalendarLink[]
}

export function purgePhoneCalendarsForDevice(devicePubkey: string, db: DatabaseType = getUserStateHandle().db): void {
	const target = deviceKey(devicePubkey)
	const transaction = db.transaction(() => {
		db.prepare(`DELETE FROM phone_calendar_links WHERE device_pubkey = ?`).run(target)
		db.prepare(`DELETE FROM phone_calendars WHERE device_pubkey = ?`).run(target)
	})
	transaction()
}
