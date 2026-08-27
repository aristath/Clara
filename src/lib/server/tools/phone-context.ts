import { randomUUID } from "node:crypto"
import type { Database as DatabaseType } from "better-sqlite3"
import { getAppHandle, type AppHandle } from "$lib/server/core/app-db"
import { getSessionsHandle } from "$lib/server/core/user-db"
import { currentUserId } from "$lib/server/core/users"
import {
	listPhoneContextObservations,
	listPhonePlaces,
	phoneContextPreferences,
	removePhonePlace,
	upsertPhonePlace,
	type PhoneContextKind,
} from "$lib/server/phone-context/store"
import { queuePhoneDeviceCommand, type PhoneDeviceCommand } from "$lib/server/phone-device/commands"
import { optionalPhoneDeviceId, resolvePhoneDevice } from "./phone-device"
import {
	optionalBooleanArg,
	optionalFiniteNumberArg,
	optionalStringArg,
	requiredStringArg,
	type BuiltinTool,
} from "./types"

const CONTEXT_KINDS = new Set<PhoneContextKind>(["location", "geofence", "activity", "device_state"])
const DEFAULT_LOCATION_MAX_AGE_MINUTES = 15
const MAX_LOCATION_MAX_AGE_MINUTES = 24 * 60

function parsedTimestamp(value: unknown, field: string): number | undefined {
	if (value === undefined || value === null || value === "") return undefined
	if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) return value
	if (typeof value !== "string") throw new Error(`${field}_invalid`)
	const parsed = Date.parse(value)
	if (!Number.isFinite(parsed)) throw new Error(`${field}_invalid`)
	return parsed
}

function contextKind(value: unknown): PhoneContextKind | undefined {
	const kind = optionalStringArg(value, "kind")?.trim() as PhoneContextKind | undefined
	if (kind !== undefined && !CONTEXT_KINDS.has(kind)) throw new Error("phone_context_kind_invalid")
	return kind
}

function trimmedOptionalArg(value: unknown, field: string): string | undefined {
	const trimmed = optionalStringArg(value, field)?.trim()
	if (!trimmed) return undefined
	return trimmed
}

function selectedPhone(args: Record<string, unknown>, userId: string, app: AppHandle) {
	return resolvePhoneDevice(optionalPhoneDeviceId(args.device_id), userId, app)
}

function publicCommand(command: PhoneDeviceCommand): Record<string, unknown> {
	return {
		id: command.id,
		kind: command.kind,
		status: command.status,
		confirmation_policy: command.confirmation_policy,
		expires_at: command.expires_at,
	}
}

function withDevice(row: Record<string, unknown>, device: { id: number; label: string }): Record<string, unknown> {
	return { ...row, device_id: device.id, device_label: device.label }
}

export function currentPhoneLocation(
	args: Record<string, unknown>,
	userId = currentUserId(),
	app: AppHandle = getAppHandle(),
	db: DatabaseType = getSessionsHandle().db,
	now = Date.now(),
): Record<string, unknown> {
	const device = selectedPhone(args, userId, app)
	const preferences = phoneContextPreferences(device.pubkey, db)
	if (preferences.locationMode === "off") throw new Error("phone_location_not_enabled")
	const maxAgeMinutes =
		optionalFiniteNumberArg(args.max_age_minutes, "max_age_minutes") ?? DEFAULT_LOCATION_MAX_AGE_MINUTES
	if (!Number.isSafeInteger(maxAgeMinutes) || maxAgeMinutes < 1 || maxAgeMinutes > MAX_LOCATION_MAX_AGE_MINUTES) {
		throw new Error("max_age_minutes_invalid")
	}
	const [latest] = listPhoneContextObservations({ kind: "location", limit: 1 }, device.pubkey, db)
	const observedAt = typeof latest?.observedAt === "number" ? latest.observedAt : 0
	const fresh = observedAt > 0 && observedAt >= now - maxAgeMinutes * 60_000
	let command: Record<string, unknown> | null = null
	if (!fresh) {
		command = publicCommand(
			queuePhoneDeviceCommand(
				device.pubkey,
				{ kind: "location_current", precision: preferences.precision },
				now,
				db,
				`user:${userId}:assistant`,
			),
		)
	}
	return {
		device_id: device.id,
		device_label: device.label,
		fresh,
		location: latest ?? null,
		command,
	}
}

export function listPhoneContextHistory(
	args: Record<string, unknown>,
	userId = currentUserId(),
	app: AppHandle = getAppHandle(),
	db: DatabaseType = getSessionsHandle().db,
): Record<string, unknown>[] {
	const device = selectedPhone(args, userId, app)
	const limit = optionalFiniteNumberArg(args.limit, "limit") ?? 50
	if (!Number.isSafeInteger(limit) || limit < 1 || limit > 500) throw new Error("phone_context_limit_invalid")
	const since = parsedTimestamp(args.since, "since")
	const until = parsedTimestamp(args.until, "until")
	if (since !== undefined && until !== undefined && since > until) throw new Error("phone_context_date_range_invalid")
	return listPhoneContextObservations({ kind: contextKind(args.kind), since, until, limit }, device.pubkey, db).map(
		(row) => withDevice(row, device),
	)
}

export function latestPhoneDeviceContext(
	args: Record<string, unknown>,
	userId = currentUserId(),
	app: AppHandle = getAppHandle(),
	db: DatabaseType = getSessionsHandle().db,
): Record<string, unknown> {
	const device = selectedPhone(args, userId, app)
	const preferences = phoneContextPreferences(device.pubkey, db)
	if (!preferences.deviceStateEnabled) throw new Error("phone_device_context_not_enabled")
	const [context] = listPhoneContextObservations({ kind: "device_state", limit: 1 }, device.pubkey, db)
	return {
		device_id: device.id,
		device_label: device.label,
		context: context ?? null,
	}
}

export function listPhoneNamedPlaces(
	args: Record<string, unknown>,
	userId = currentUserId(),
	app: AppHandle = getAppHandle(),
	db: DatabaseType = getSessionsHandle().db,
): Record<string, unknown>[] {
	const device = selectedPhone(args, userId, app)
	return listPhonePlaces(device.pubkey, db).map((place) => withDevice(place, device))
}

export function savePhoneNamedPlace(
	args: Record<string, unknown>,
	userId = currentUserId(),
	app: AppHandle = getAppHandle(),
	db: DatabaseType = getSessionsHandle().db,
	now = Date.now(),
): Record<string, unknown> {
	const device = selectedPhone(args, userId, app)
	const id = trimmedOptionalArg(args.place_id, "place_id") ?? randomUUID()
	const name = requiredStringArg(args.name, "name")
	const latitude = optionalFiniteNumberArg(args.latitude, "latitude")
	const longitude = optionalFiniteNumberArg(args.longitude, "longitude")
	const radiusMeters = optionalFiniteNumberArg(args.radius_meters, "radius_meters") ?? 150
	if (latitude === undefined || longitude === undefined) throw new Error("phone_place_location_required")
	const enabled = optionalBooleanArg(args.enabled, "enabled") ?? true
	return withDevice(
		upsertPhonePlace({ id, name, latitude, longitude, radiusMeters, enabled }, device.pubkey, now, db),
		device,
	)
}

export function removePhoneNamedPlace(
	args: Record<string, unknown>,
	userId = currentUserId(),
	app: AppHandle = getAppHandle(),
	db: DatabaseType = getSessionsHandle().db,
): Record<string, unknown> {
	const device = selectedPhone(args, userId, app)
	const placeId = requiredStringArg(args.place_id, "place_id")
	return {
		removed: removePhonePlace({ id: placeId }, device.pubkey, db),
		place_id: placeId,
		device_id: device.id,
		device_label: device.label,
	}
}

export function preparePhoneNavigation(
	args: Record<string, unknown>,
	userId = currentUserId(),
	app: AppHandle = getAppHandle(),
	db: DatabaseType = getSessionsHandle().db,
	now = Date.now(),
): Record<string, unknown> {
	const device = selectedPhone(args, userId, app)
	const mode = trimmedOptionalArg(args.mode, "mode") ?? "navigate"
	if (mode !== "show" && mode !== "navigate") throw new Error("navigation_mode_invalid")
	const command = queuePhoneDeviceCommand(
		device.pubkey,
		{
			kind: "navigation_prepare",
			query: optionalStringArg(args.query, "query"),
			latitude: optionalFiniteNumberArg(args.latitude, "latitude"),
			longitude: optionalFiniteNumberArg(args.longitude, "longitude"),
			label: optionalStringArg(args.label, "label"),
			mode,
		},
		now,
		db,
		`user:${userId}:assistant`,
	)
	return { ...publicCommand(command), device_id: device.id, device_label: device.label }
}

const deviceIdProperty = {
	type: "number",
	description: "Optional paired Android device ID. Required when more than one active phone is paired.",
} as const

export const phoneContextTools: BuiltinTool[] = [
	{
		name: "phone_location_current",
		definition: {
			type: "function",
			function: {
				name: "phone_location_current",
				description:
					"Return a recent consented phone location, or request one bounded current reading at the precision already approved on that phone. Never enables location or background tracking.",
				parameters: {
					type: "object",
					properties: {
						device_id: deviceIdProperty,
						max_age_minutes: {
							type: "number",
							description: "Maximum acceptable age from 1 to 1440 minutes; defaults to 15.",
						},
					},
				},
			},
		},
		execute: (args) => {
			const result = currentPhoneLocation(args)
			return result.fresh
				? { ok: true, text: "Returned the phone's latest approved location.", data: result }
				: {
						ok: true,
						text: "The retained location is stale or unavailable; a bounded refresh is queued for the phone.",
						data: result,
					}
		},
	},
	{
		name: "phone_context_history",
		definition: {
			type: "function",
			function: {
				name: "phone_context_history",
				description:
					"Query retained, consented Android location, geofence, activity, or device-state observations for one owned live phone.",
				parameters: {
					type: "object",
					properties: {
						device_id: deviceIdProperty,
						kind: {
							type: "string",
							enum: ["location", "geofence", "activity", "device_state"],
							description: "Optional observation category.",
						},
						since: { type: "string", description: "Optional ISO-8601 lower time bound." },
						until: { type: "string", description: "Optional ISO-8601 upper time bound." },
						limit: { type: "number", description: "Maximum rows, 1 to 500; defaults to 50." },
					},
				},
			},
		},
		execute: (args) => {
			const observations = listPhoneContextHistory(args)
			return {
				ok: true,
				text: `${observations.length} retained phone context observation${observations.length === 1 ? "" : "s"}.`,
				data: { observations },
			}
		},
	},
	{
		name: "phone_device_context",
		definition: {
			type: "function",
			function: {
				name: "phone_device_context",
				description:
					"Return the latest consented battery, charging, power-save, connectivity, headset, and approved Bluetooth state from one phone.",
				parameters: { type: "object", properties: { device_id: deviceIdProperty } },
			},
		},
		execute: (args) => ({
			ok: true,
			text: "Returned the latest approved phone state.",
			data: latestPhoneDeviceContext(args),
		}),
	},
	{
		name: "phone_place_list",
		definition: {
			type: "function",
			function: {
				name: "phone_place_list",
				description: "List named places configured for one owned live Android phone.",
				parameters: { type: "object", properties: { device_id: deviceIdProperty } },
			},
		},
		execute: (args) => {
			const places = listPhoneNamedPlaces(args)
			return {
				ok: true,
				text: `${places.length} named place${places.length === 1 ? "" : "s"}.`,
				data: { places },
			}
		},
	},
	{
		name: "phone_place_save",
		definition: {
			type: "function",
			function: {
				name: "phone_place_save",
				description:
					"Create or update a named place after an explicit user request. This does not enable background location; the phone's existing location authority remains unchanged.",
				parameters: {
					type: "object",
					properties: {
						device_id: deviceIdProperty,
						place_id: {
							type: "string",
							description: "Existing place UUID when updating; omit when creating.",
						},
						name: { type: "string", description: "Human-readable place name." },
						latitude: { type: "number", description: "Latitude from -90 through 90." },
						longitude: { type: "number", description: "Longitude from -180 through 180." },
						radius_meters: { type: "number", description: "Geofence radius from 50 to 10000 metres." },
						enabled: { type: "boolean", description: "Whether this place may register a geofence." },
					},
					required: ["name", "latitude", "longitude"],
				},
			},
		},
		execute: (args) => ({
			ok: true,
			text: "Saved the named phone place.",
			data: { place: savePhoneNamedPlace(args) },
		}),
	},
	{
		name: "phone_place_remove",
		definition: {
			type: "function",
			function: {
				name: "phone_place_remove",
				description: "Remove a named place from one phone after an explicit user request.",
				parameters: {
					type: "object",
					properties: {
						device_id: deviceIdProperty,
						place_id: {
							type: "string",
							description: "Exact named-place UUID returned by phone_place_list.",
						},
					},
					required: ["place_id"],
				},
			},
		},
		execute: (args) => {
			const result = removePhoneNamedPlace(args)
			return {
				ok: result.removed === true,
				text:
					result.removed === true ? "Removed the named phone place." : "The named phone place was not found.",
				data: result,
			}
		},
	},
	{
		name: "phone_navigation_open",
		definition: {
			type: "function",
			function: {
				name: "phone_navigation_open",
				description:
					"Prepare a bounded destination in the phone's chosen mapping application. The phone shows an explicit local confirmation before leaving Clara.",
				parameters: {
					type: "object",
					properties: {
						device_id: deviceIdProperty,
						query: { type: "string", description: "Plain destination search; URI schemes are rejected." },
						latitude: { type: "number", description: "Optional destination latitude." },
						longitude: { type: "number", description: "Optional destination longitude." },
						label: { type: "string", description: "Optional map label for a coordinate destination." },
						mode: {
							type: "string",
							enum: ["show", "navigate"],
							description: "Show the destination or prepare navigation; defaults to navigate.",
						},
					},
				},
			},
		},
		execute: (args) => ({
			ok: true,
			text: "The navigation request is waiting for confirmation on the phone.",
			data: { command: preparePhoneNavigation(args) },
		}),
	},
]
