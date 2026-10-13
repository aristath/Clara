import type { Database as DatabaseType } from "better-sqlite3"
import { getUserStateHandle } from "$lib/server/core/user-db"

export type PhoneLocationMode = "off" | "on_demand" | "background"
export type PhoneLocationPrecision = "approximate" | "precise"
export type PhoneContextKind = "location" | "geofence" | "activity" | "device_state"

export interface PhoneContextPreferences {
	locationMode: PhoneLocationMode
	precision: PhoneLocationPrecision
	activityEnabled: boolean
	deviceStateEnabled: boolean
	bluetoothEnabled: boolean
	approvedBluetoothDevices: { id: string; name: string }[]
	retentionDays: number
	sampleIntervalMinutes: number
	updatedAt: number
}

export interface StoredPhonePlace {
	record_key: string
	id: string
	device_pubkey: string
	name: string
	latitude: number
	longitude: number
	radius_meters: number
	enabled: number
	created_at: number
	updated_at: number
}

export interface StoredPhoneContextObservation {
	record_key: string
	id: string
	device_pubkey: string
	schema_version: number
	kind: PhoneContextKind
	observed_at: number
	received_at: number
	source: string
	provenance: string
	sensitivity: string
	payload_json: string
}

interface PreferenceRow {
	device_pubkey: string
	location_mode: PhoneLocationMode
	precision: PhoneLocationPrecision
	activity_enabled: number
	device_state_enabled: number
	bluetooth_enabled: number
	bluetooth_devices_json: string
	retention_days: number
	sample_interval_minutes: number
	updated_at: number
}

interface NormalizedObservation {
	id: string
	schemaVersion: 1
	kind: PhoneContextKind
	observedAt: number
	source: "android"
	provenance: string
	sensitivity: string
	data: Record<string, unknown>
}

const DEFAULT_RETENTION_DAYS = 30
const DEFAULT_SAMPLE_INTERVAL_MINUTES = 30
const RETENTION_DAY_MS = 24 * 60 * 60_000
const MAX_CLOCK_SKEW_MS = 5 * 60_000
const MAX_DEVICE_KEY = 1_024
const MAX_PLACE_NAME = 100
const MAX_PROVIDER = 80
const MAX_BLUETOOTH_NAME = 200
const MAX_OBSERVATIONS_PER_BATCH = 100
const MAX_BATCH_JSON_CHARS = 512_000
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const HASH_ID = /^[0-9a-f]{64}$/i
const SAMPLE_INTERVALS = new Set([15, 30, 60, 180, 360])
const ACTIVITIES = new Set(["stationary", "walking", "running", "cycling", "driving", "unknown"])
const ACTIVITY_TRANSITIONS = new Set(["enter", "exit", "sample"])
const GEOFENCE_TRANSITIONS = new Set(["enter", "exit", "dwell"])
const NETWORK_TYPES = new Set(["none", "wifi", "cellular", "ethernet", "vpn", "other"])
const HEADSET_STATES = new Set(["none", "wired", "bluetooth", "usb", "multiple"])

function dbOrDefault(db?: DatabaseType): DatabaseType {
	return db ?? getUserStateHandle().db
}

function validDevice(value: string): string {
	const device = value.trim()
	if (device.length < 16 || device.length > MAX_DEVICE_KEY || hasInvalidControl(device, false)) {
		throw new Error("device_identity_invalid")
	}
	return device
}

function hasInvalidControl(value: string, multiline: boolean): boolean {
	for (const character of value) {
		const code = character.charCodeAt(0)
		if (code === 0x7f) return true
		if (code <= 0x1f && (!multiline || (code !== 0x09 && code !== 0x0a && code !== 0x0d))) return true
	}
	return false
}

function requiredObject(value: unknown, error: string): Record<string, unknown> {
	if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(error)
	return value as Record<string, unknown>
}

function requiredBoolean(value: unknown, error: string): boolean {
	if (typeof value !== "boolean") throw new Error(error)
	return value
}

function requiredSafeInt(value: unknown, error: string): number {
	if (typeof value !== "number" || !Number.isSafeInteger(value)) throw new Error(error)
	return value
}

function requiredFinite(value: unknown, min: number, max: number, error: string): number {
	if (typeof value !== "number" || !Number.isFinite(value) || value < min || value > max) throw new Error(error)
	return value
}

function optionalFinite(value: unknown, min: number, max: number, error: string): number | undefined {
	if (value === undefined || value === null) return undefined
	return requiredFinite(value, min, max, error)
}

function requiredString(value: unknown, max: number, error: string): string {
	if (typeof value !== "string") throw new Error(error)
	const trimmed = value.trim()
	if (!trimmed || trimmed.length > max || hasInvalidControl(trimmed, false)) throw new Error(error)
	return trimmed
}

function requiredUuid(value: unknown, error: string): string {
	const id = requiredString(value, 36, error).toLowerCase()
	if (!UUID.test(id)) throw new Error(error)
	return id
}

function locationMode(value: unknown): PhoneLocationMode {
	if (value !== "off" && value !== "on_demand" && value !== "background") {
		throw new Error("phone_context_location_mode_invalid")
	}
	return value
}

function precision(value: unknown): PhoneLocationPrecision {
	if (value !== "approximate" && value !== "precise") throw new Error("phone_context_precision_invalid")
	return value
}

function publicPreferences(row?: PreferenceRow): PhoneContextPreferences {
	return {
		locationMode: row?.location_mode ?? "off",
		precision: row?.precision ?? "approximate",
		activityEnabled: row?.activity_enabled === 1,
		deviceStateEnabled: row?.device_state_enabled === 1,
		bluetoothEnabled: row?.bluetooth_enabled === 1,
		approvedBluetoothDevices: row ? (JSON.parse(row.bluetooth_devices_json) as { id: string; name: string }[]) : [],
		retentionDays: row?.retention_days ?? DEFAULT_RETENTION_DAYS,
		sampleIntervalMinutes: row?.sample_interval_minutes ?? DEFAULT_SAMPLE_INTERVAL_MINUTES,
		updatedAt: row?.updated_at ?? 0,
	}
}

export function phoneContextPreferences(devicePubkey: string, db?: DatabaseType): PhoneContextPreferences {
	const device = validDevice(devicePubkey)
	const row = dbOrDefault(db)
		.prepare(`SELECT * FROM phone_context_preferences WHERE device_pubkey = ?`)
		.get(device) as PreferenceRow | undefined
	return publicPreferences(row)
}

export function configurePhoneContext(
	payload: Record<string, unknown>,
	devicePubkey: string,
	now = Date.now(),
	db?: DatabaseType,
): PhoneContextPreferences & { pruned: number } {
	const target = dbOrDefault(db)
	const device = validDevice(devicePubkey)
	const mode = locationMode(payload.locationMode)
	const approvedPrecision = precision(payload.precision)
	const activityEnabled = requiredBoolean(payload.activityEnabled, "phone_context_activity_enabled_invalid")
	const deviceStateEnabled = requiredBoolean(payload.deviceStateEnabled, "phone_context_device_state_enabled_invalid")
	const bluetoothEnabled = requiredBoolean(payload.bluetoothEnabled, "phone_context_bluetooth_enabled_invalid")
	if (bluetoothEnabled && !deviceStateEnabled) throw new Error("phone_context_bluetooth_requires_device_state")
	const approvedBluetoothDevices = normalizeApprovedBluetoothDevices(payload.approvedBluetoothDevices)
	if (!bluetoothEnabled && approvedBluetoothDevices.length > 0) {
		throw new Error("phone_context_bluetooth_not_approved")
	}
	const retentionDays = requiredSafeInt(payload.retentionDays, "phone_context_retention_invalid")
	if (retentionDays < 1 || retentionDays > 365) throw new Error("phone_context_retention_invalid")
	const sampleIntervalMinutes = requiredSafeInt(
		payload.sampleIntervalMinutes,
		"phone_context_sample_interval_invalid",
	)
	if (!SAMPLE_INTERVALS.has(sampleIntervalMinutes)) throw new Error("phone_context_sample_interval_invalid")
	if (!Number.isSafeInteger(now) || now < 0) throw new Error("phone_context_timestamp_invalid")

	target
		.prepare(
			`INSERT INTO phone_context_preferences
			 (device_pubkey, location_mode, precision, activity_enabled, device_state_enabled, bluetooth_enabled,
			  bluetooth_devices_json, retention_days, sample_interval_minutes, updated_at)
			 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
			 ON CONFLICT(device_pubkey) DO UPDATE SET
			   location_mode = excluded.location_mode,
			   precision = excluded.precision,
			   activity_enabled = excluded.activity_enabled,
			   device_state_enabled = excluded.device_state_enabled,
			   bluetooth_enabled = excluded.bluetooth_enabled,
			   bluetooth_devices_json = excluded.bluetooth_devices_json,
			   retention_days = excluded.retention_days,
			   sample_interval_minutes = excluded.sample_interval_minutes,
			   updated_at = excluded.updated_at`,
		)
		.run(
			device,
			mode,
			approvedPrecision,
			activityEnabled ? 1 : 0,
			deviceStateEnabled ? 1 : 0,
			bluetoothEnabled ? 1 : 0,
			JSON.stringify(approvedBluetoothDevices),
			retentionDays,
			sampleIntervalMinutes,
			now,
		)
	const pruned = prunePhoneContextHistory(now, target, device)
	return { ...phoneContextPreferences(device, target), pruned }
}

function normalizeLocation(
	data: Record<string, unknown>,
	preferences: PhoneContextPreferences,
): Record<string, unknown> {
	if (preferences.locationMode === "off") throw new Error("phone_context_location_not_approved")
	const observedPrecision = precision(data.precision)
	if (observedPrecision === "precise" && preferences.precision !== "precise") {
		throw new Error("phone_context_precision_not_approved")
	}
	const captureReason = requiredString(data.captureReason, 40, "phone_context_capture_reason_invalid")
	if (captureReason === "background_sample" && preferences.locationMode !== "background") {
		throw new Error("phone_context_background_not_approved")
	}
	if (!new Set(["current_request", "background_sample", "place_editor", "geofence_transition"]).has(captureReason)) {
		throw new Error("phone_context_capture_reason_invalid")
	}
	const result: Record<string, unknown> = {
		latitude: requiredFinite(data.latitude, -90, 90, "phone_context_latitude_invalid"),
		longitude: requiredFinite(data.longitude, -180, 180, "phone_context_longitude_invalid"),
		accuracyMeters: requiredFinite(data.accuracyMeters, 0, 100_000, "phone_context_accuracy_invalid"),
		precision: observedPrecision,
		provider: requiredString(data.provider, MAX_PROVIDER, "phone_context_provider_invalid"),
		isMock: requiredBoolean(data.isMock, "phone_context_mock_state_invalid"),
		captureReason,
	}
	const altitudeMeters = optionalFinite(data.altitudeMeters, -20_000, 100_000, "phone_context_altitude_invalid")
	const speedMetersPerSecond = optionalFinite(data.speedMetersPerSecond, 0, 1_000, "phone_context_speed_invalid")
	const bearingDegrees = optionalFinite(data.bearingDegrees, 0, 360, "phone_context_bearing_invalid")
	if (altitudeMeters !== undefined) result.altitudeMeters = altitudeMeters
	if (speedMetersPerSecond !== undefined) result.speedMetersPerSecond = speedMetersPerSecond
	if (bearingDegrees !== undefined) result.bearingDegrees = bearingDegrees
	return result
}

function normalizeGeofence(
	data: Record<string, unknown>,
	preferences: PhoneContextPreferences,
): Record<string, unknown> {
	if (preferences.locationMode !== "background") throw new Error("phone_context_background_not_approved")
	const transition = requiredString(data.transition, 20, "phone_context_geofence_transition_invalid")
	if (!GEOFENCE_TRANSITIONS.has(transition)) throw new Error("phone_context_geofence_transition_invalid")
	const result: Record<string, unknown> = {
		placeId: requiredUuid(data.placeId, "phone_context_place_id_invalid"),
		transition,
	}
	const latitude = optionalFinite(data.latitude, -90, 90, "phone_context_latitude_invalid")
	const longitude = optionalFinite(data.longitude, -180, 180, "phone_context_longitude_invalid")
	const accuracyMeters = optionalFinite(data.accuracyMeters, 0, 100_000, "phone_context_accuracy_invalid")
	if ((latitude === undefined) !== (longitude === undefined))
		throw new Error("phone_context_geofence_location_invalid")
	if (latitude !== undefined) result.latitude = latitude
	if (longitude !== undefined) result.longitude = longitude
	if (accuracyMeters !== undefined) result.accuracyMeters = accuracyMeters
	return result
}

function normalizeActivity(
	data: Record<string, unknown>,
	preferences: PhoneContextPreferences,
): Record<string, unknown> {
	if (!preferences.activityEnabled) throw new Error("phone_context_activity_not_approved")
	const value = requiredString(data.activity, 30, "phone_context_activity_invalid")
	if (!ACTIVITIES.has(value)) throw new Error("phone_context_activity_invalid")
	const transition = requiredString(data.transition, 20, "phone_context_activity_transition_invalid")
	if (!ACTIVITY_TRANSITIONS.has(transition)) throw new Error("phone_context_activity_transition_invalid")
	const confidence =
		transition === "sample"
			? requiredSafeInt(data.confidence, "phone_context_activity_confidence_invalid")
			: undefined
	if (transition !== "sample" && data.confidence !== undefined) {
		throw new Error("phone_context_activity_confidence_invalid")
	}
	if (confidence !== undefined && (confidence < 0 || confidence > 100)) {
		throw new Error("phone_context_activity_confidence_invalid")
	}
	return {
		activity: value,
		...(confidence === undefined ? {} : { confidence }),
		transition,
	}
}

function normalizeApprovedBluetoothDevices(value: unknown): { id: string; name: string }[] {
	if (!Array.isArray(value) || value.length > 20) throw new Error("phone_context_bluetooth_allowlist_invalid")
	const seen = new Set<string>()
	return value.map((entry) => {
		const row = requiredObject(entry, "phone_context_bluetooth_allowlist_invalid")
		const id = requiredString(row.id, 64, "phone_context_bluetooth_id_invalid").toLowerCase()
		if (!HASH_ID.test(id) || seen.has(id)) throw new Error("phone_context_bluetooth_id_invalid")
		seen.add(id)
		return {
			id,
			name: requiredString(row.name, MAX_BLUETOOTH_NAME, "phone_context_bluetooth_name_invalid"),
		}
	})
}

function normalizeBluetooth(value: unknown, preferences: PhoneContextPreferences): Record<string, unknown>[] {
	if (value === undefined) return []
	if (!Array.isArray(value) || value.length > 20) throw new Error("phone_context_bluetooth_invalid")
	if (value.length === 0) return []
	if (!preferences.bluetoothEnabled) throw new Error("phone_context_bluetooth_not_approved")
	const approved = new Map(preferences.approvedBluetoothDevices.map((device) => [device.id, device.name]))
	return value.map((entry) => {
		const row = requiredObject(entry, "phone_context_bluetooth_invalid")
		const id = requiredString(row.id, 64, "phone_context_bluetooth_id_invalid")
		if (!HASH_ID.test(id) || !approved.has(id.toLowerCase())) {
			throw new Error("phone_context_bluetooth_device_not_approved")
		}
		return {
			id: id.toLowerCase(),
			name: approved.get(id.toLowerCase())!,
			connected: requiredBoolean(row.connected, "phone_context_bluetooth_state_invalid"),
		}
	})
}

function normalizeDeviceState(
	data: Record<string, unknown>,
	preferences: PhoneContextPreferences,
): Record<string, unknown> {
	if (!preferences.deviceStateEnabled) throw new Error("phone_context_device_state_not_approved")
	const network = requiredObject(data.network, "phone_context_network_invalid")
	const networkType = requiredString(network.type, 20, "phone_context_network_type_invalid")
	if (!NETWORK_TYPES.has(networkType)) throw new Error("phone_context_network_type_invalid")
	const headset = requiredString(data.headset, 20, "phone_context_headset_invalid")
	if (!HEADSET_STATES.has(headset)) throw new Error("phone_context_headset_invalid")
	const batteryPercent =
		data.batteryPercent === null ? null : requiredSafeInt(data.batteryPercent, "phone_context_battery_invalid")
	if (batteryPercent !== null && (batteryPercent < 0 || batteryPercent > 100)) {
		throw new Error("phone_context_battery_invalid")
	}
	return {
		batteryPercent,
		charging: requiredBoolean(data.charging, "phone_context_charging_invalid"),
		powerSave: requiredBoolean(data.powerSave, "phone_context_power_save_invalid"),
		network: {
			type: networkType,
			metered: requiredBoolean(network.metered, "phone_context_network_metered_invalid"),
			validated: requiredBoolean(network.validated, "phone_context_network_validated_invalid"),
		},
		headset,
		bluetooth: normalizeBluetooth(data.bluetooth, preferences),
	}
}

function normalizeObservation(
	value: unknown,
	preferences: PhoneContextPreferences,
	receivedAt: number,
): NormalizedObservation {
	const row = requiredObject(value, "phone_context_observation_invalid")
	const id = requiredUuid(row.id, "phone_context_observation_id_invalid")
	if (row.schemaVersion !== 1) throw new Error("phone_context_schema_version_invalid")
	const kind = requiredString(row.kind, 30, "phone_context_kind_invalid") as PhoneContextKind
	if (!new Set<PhoneContextKind>(["location", "geofence", "activity", "device_state"]).has(kind)) {
		throw new Error("phone_context_kind_invalid")
	}
	const observedAt = requiredSafeInt(row.observedAt, "phone_context_timestamp_invalid")
	if (observedAt < 0 || observedAt > receivedAt + MAX_CLOCK_SKEW_MS)
		throw new Error("phone_context_timestamp_invalid")
	if (row.source !== "android") throw new Error("phone_context_source_invalid")
	const provenance = requiredString(row.provenance, 80, "phone_context_provenance_invalid")
	const sensitivity = requiredString(row.sensitivity, 40, "phone_context_sensitivity_invalid")
	const data = requiredObject(row.data, "phone_context_data_invalid")
	let normalizedData: Record<string, unknown>
	if (kind === "location") {
		if (!new Set(["fused_location", "location_manager"]).has(provenance)) {
			throw new Error("phone_context_provenance_invalid")
		}
		normalizedData = normalizeLocation(data, preferences)
		const expectedSensitivity = normalizedData.precision === "precise" ? "precise_location" : "approximate_location"
		if (sensitivity !== expectedSensitivity) throw new Error("phone_context_sensitivity_invalid")
	} else if (kind === "geofence") {
		if (!new Set(["play_services_geofence", "local_geofence"]).has(provenance)) {
			throw new Error("phone_context_provenance_invalid")
		}
		if (sensitivity !== "precise_location") throw new Error("phone_context_sensitivity_invalid")
		normalizedData = normalizeGeofence(data, preferences)
	} else if (kind === "activity") {
		if (provenance !== "activity_recognition" || sensitivity !== "device_context") {
			throw new Error("phone_context_provenance_invalid")
		}
		normalizedData = normalizeActivity(data, preferences)
	} else {
		if (provenance !== "android_system" || sensitivity !== "device_context") {
			throw new Error("phone_context_provenance_invalid")
		}
		normalizedData = normalizeDeviceState(data, preferences)
	}
	return {
		id,
		schemaVersion: 1,
		kind,
		observedAt,
		source: "android",
		provenance,
		sensitivity,
		data: normalizedData,
	}
}

export function upsertPhoneContextObservations(
	payload: Record<string, unknown>,
	devicePubkey: string,
	receivedAt = Date.now(),
	db?: DatabaseType,
): { accepted: number; duplicates: number; pruned: number } {
	const target = dbOrDefault(db)
	const device = validDevice(devicePubkey)
	if (!Number.isSafeInteger(receivedAt) || receivedAt < 0) throw new Error("phone_context_timestamp_invalid")
	if (
		!Array.isArray(payload.observations) ||
		payload.observations.length < 1 ||
		payload.observations.length > MAX_OBSERVATIONS_PER_BATCH
	) {
		throw new Error("phone_context_observation_batch_invalid")
	}
	if (JSON.stringify(payload).length > MAX_BATCH_JSON_CHARS)
		throw new Error("phone_context_observation_batch_too_large")
	const preferences = phoneContextPreferences(device, target)
	const observations = payload.observations.map((value) => normalizeObservation(value, preferences, receivedAt))
	let accepted = 0
	let duplicates = 0
	target.transaction(() => {
		for (const observation of observations) {
			const recordKey = `${device}:${observation.id}`
			const payloadJson = JSON.stringify(observation.data)
			const existing = target
				.prepare(`SELECT * FROM phone_context_observations WHERE record_key = ?`)
				.get(recordKey) as StoredPhoneContextObservation | undefined
			if (existing) {
				if (
					existing.schema_version !== observation.schemaVersion ||
					existing.kind !== observation.kind ||
					existing.observed_at !== observation.observedAt ||
					existing.source !== observation.source ||
					existing.provenance !== observation.provenance ||
					existing.sensitivity !== observation.sensitivity ||
					existing.payload_json !== payloadJson
				) {
					throw new Error("phone_context_observation_conflict")
				}
				duplicates += 1
				continue
			}
			target
				.prepare(
					`INSERT INTO phone_context_observations
					 (record_key, id, device_pubkey, schema_version, kind, observed_at, received_at, source,
					  provenance, sensitivity, payload_json)
					 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
				)
				.run(
					recordKey,
					observation.id,
					device,
					observation.schemaVersion,
					observation.kind,
					observation.observedAt,
					receivedAt,
					observation.source,
					observation.provenance,
					observation.sensitivity,
					payloadJson,
				)
			accepted += 1
		}
	})()
	return { accepted, duplicates, pruned: prunePhoneContextHistory(receivedAt, target, device) }
}

export function listPhoneContextObservations(
	query: { kind?: PhoneContextKind; since?: number; until?: number; limit?: number },
	devicePubkey: string,
	db?: DatabaseType,
): Record<string, unknown>[] {
	const target = dbOrDefault(db)
	const device = validDevice(devicePubkey)
	const where = ["device_pubkey = ?"]
	const params: unknown[] = [device]
	if (query.kind !== undefined) {
		if (!new Set<PhoneContextKind>(["location", "geofence", "activity", "device_state"]).has(query.kind)) {
			throw new Error("phone_context_kind_invalid")
		}
		where.push("kind = ?")
		params.push(query.kind)
	}
	for (const [field, value, operator] of [
		["since", query.since, ">="],
		["until", query.until, "<="],
	] as const) {
		if (value === undefined) continue
		if (!Number.isSafeInteger(value) || value < 0) throw new Error(`phone_context_${field}_invalid`)
		where.push(`observed_at ${operator} ?`)
		params.push(value)
	}
	const limit = query.limit ?? 100
	if (!Number.isSafeInteger(limit) || limit < 1 || limit > 500) throw new Error("phone_context_limit_invalid")
	params.push(limit)
	const rows = target
		.prepare(
			`SELECT * FROM phone_context_observations WHERE ${where.join(" AND ")}
			 ORDER BY observed_at DESC, id DESC LIMIT ?`,
		)
		.all(...params) as StoredPhoneContextObservation[]
	return rows.map((row) => ({
		id: row.id,
		schemaVersion: row.schema_version,
		kind: row.kind,
		observedAt: row.observed_at,
		receivedAt: row.received_at,
		source: row.source,
		provenance: row.provenance,
		sensitivity: row.sensitivity,
		data: JSON.parse(row.payload_json) as Record<string, unknown>,
	}))
}

/** Return one observation only when it belongs to the selected phone. */
export function phoneContextObservation(
	id: string,
	devicePubkey: string,
	db?: DatabaseType,
): Record<string, unknown> | null {
	const observationId = requiredUuid(id, "phone_context_observation_id_invalid")
	const device = validDevice(devicePubkey)
	const row = dbOrDefault(db)
		.prepare(`SELECT * FROM phone_context_observations WHERE device_pubkey = ? AND id = ?`)
		.get(device, observationId) as StoredPhoneContextObservation | undefined
	if (!row) return null
	return {
		id: row.id,
		schemaVersion: row.schema_version,
		kind: row.kind,
		observedAt: row.observed_at,
		receivedAt: row.received_at,
		source: row.source,
		provenance: row.provenance,
		sensitivity: row.sensitivity,
		data: JSON.parse(row.payload_json) as Record<string, unknown>,
	}
}

function publicPlace(row: StoredPhonePlace): Record<string, unknown> {
	return {
		id: row.id,
		name: row.name,
		latitude: row.latitude,
		longitude: row.longitude,
		radiusMeters: row.radius_meters,
		enabled: row.enabled === 1,
		createdAt: row.created_at,
		updatedAt: row.updated_at,
	}
}

export function upsertPhonePlace(
	payload: Record<string, unknown>,
	devicePubkey: string,
	now = Date.now(),
	db?: DatabaseType,
): Record<string, unknown> {
	const target = dbOrDefault(db)
	const device = validDevice(devicePubkey)
	if (phoneContextPreferences(device, target).locationMode === "off")
		throw new Error("phone_context_location_not_approved")
	const id = requiredUuid(payload.id, "phone_place_id_invalid")
	const name = requiredString(payload.name, MAX_PLACE_NAME, "phone_place_name_invalid")
	const latitude = requiredFinite(payload.latitude, -90, 90, "phone_context_latitude_invalid")
	const longitude = requiredFinite(payload.longitude, -180, 180, "phone_context_longitude_invalid")
	const radiusMeters = requiredFinite(payload.radiusMeters, 50, 10_000, "phone_place_radius_invalid")
	const enabled = requiredBoolean(payload.enabled, "phone_place_enabled_invalid")
	if (!Number.isSafeInteger(now) || now < 0) throw new Error("phone_context_timestamp_invalid")
	const conflict = target
		.prepare(`SELECT id FROM phone_places WHERE device_pubkey = ? AND name = ? COLLATE NOCASE AND id <> ?`)
		.get(device, name, id) as { id: string } | undefined
	if (conflict) throw new Error("phone_place_name_conflict")
	const recordKey = `${device}:${id}`
	target
		.prepare(
			`INSERT INTO phone_places
			 (record_key, id, device_pubkey, name, latitude, longitude, radius_meters, enabled, created_at, updated_at)
			 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
			 ON CONFLICT(record_key) DO UPDATE SET
			   name = excluded.name,
			   latitude = excluded.latitude,
			   longitude = excluded.longitude,
			   radius_meters = excluded.radius_meters,
			   enabled = excluded.enabled,
			   updated_at = MAX(phone_places.updated_at, excluded.updated_at)`,
		)
		.run(recordKey, id, device, name, latitude, longitude, radiusMeters, enabled ? 1 : 0, now, now)
	const row = target.prepare(`SELECT * FROM phone_places WHERE record_key = ?`).get(recordKey) as StoredPhonePlace
	return publicPlace(row)
}

export function listPhonePlaces(devicePubkey: string, db?: DatabaseType): Record<string, unknown>[] {
	const target = dbOrDefault(db)
	const device = validDevice(devicePubkey)
	return (
		target
			.prepare(`SELECT * FROM phone_places WHERE device_pubkey = ? ORDER BY name COLLATE NOCASE, id`)
			.all(device) as StoredPhonePlace[]
	).map(publicPlace)
}

export function removePhonePlace(payload: Record<string, unknown>, devicePubkey: string, db?: DatabaseType): boolean {
	const target = dbOrDefault(db)
	const device = validDevice(devicePubkey)
	const id = requiredUuid(payload.id, "phone_place_id_invalid")
	return target.prepare(`DELETE FROM phone_places WHERE device_pubkey = ? AND id = ?`).run(device, id).changes === 1
}

export function prunePhoneContextHistory(now = Date.now(), db?: DatabaseType, devicePubkey?: string): number {
	const target = dbOrDefault(db)
	if (!Number.isSafeInteger(now) || now < 0) throw new Error("phone_context_timestamp_invalid")
	const devices = devicePubkey
		? [validDevice(devicePubkey)]
		: (target.prepare(`SELECT DISTINCT device_pubkey FROM phone_context_observations`).pluck().all() as string[])
	let deleted = 0
	for (const device of devices) {
		const cutoff = now - phoneContextPreferences(device, target).retentionDays * RETENTION_DAY_MS
		deleted += target
			.prepare(`DELETE FROM phone_context_observations WHERE device_pubkey = ? AND observed_at < ?`)
			.run(device, cutoff).changes
	}
	return deleted
}

export function purgePhoneContext(
	payload: Record<string, unknown>,
	devicePubkey: string,
	db?: DatabaseType,
): { observations: number; places: number } {
	const target = dbOrDefault(db)
	const device = validDevice(devicePubkey)
	const scope = payload.scope
	if (!new Set(["all", "location", "activity", "device_state", "places"]).has(String(scope))) {
		throw new Error("phone_context_purge_scope_invalid")
	}
	let observations = 0
	let places = 0
	target.transaction(() => {
		if (scope === "all") {
			observations = target
				.prepare(`DELETE FROM phone_context_observations WHERE device_pubkey = ?`)
				.run(device).changes
			places = target.prepare(`DELETE FROM phone_places WHERE device_pubkey = ?`).run(device).changes
		} else if (scope === "location") {
			observations = target
				.prepare(
					`DELETE FROM phone_context_observations WHERE device_pubkey = ? AND kind IN ('location', 'geofence')`,
				)
				.run(device).changes
		} else if (scope === "places") {
			places = target.prepare(`DELETE FROM phone_places WHERE device_pubkey = ?`).run(device).changes
		} else {
			observations = target
				.prepare(`DELETE FROM phone_context_observations WHERE device_pubkey = ? AND kind = ?`)
				.run(device, scope).changes
		}
	})()
	return { observations, places }
}

export function purgePhoneContextForDevice(
	devicePubkey: string,
	db?: DatabaseType,
): { observations: number; places: number; preferences: number } {
	const target = dbOrDefault(db)
	const device = validDevice(devicePubkey)
	let observations = 0
	let places = 0
	let preferences = 0
	target.transaction(() => {
		observations = target
			.prepare(`DELETE FROM phone_context_observations WHERE device_pubkey = ?`)
			.run(device).changes
		places = target.prepare(`DELETE FROM phone_places WHERE device_pubkey = ?`).run(device).changes
		preferences = target
			.prepare(`DELETE FROM phone_context_preferences WHERE device_pubkey = ?`)
			.run(device).changes
	})()
	return { observations, places, preferences }
}
