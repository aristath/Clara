import { createHash } from "node:crypto"
import type { Database as DatabaseType } from "better-sqlite3"
import { getUserStateHandle } from "$lib/server/core/user-db"
import {
	PHONE_HEALTH_HISTORY_DAYS,
	PHONE_HEALTH_RECORDS,
	phoneHealthRecordDefinition,
	type PhoneHealthRecordType,
} from "./catalog"
import { normalizePhoneHealthWrite } from "./write"

export interface PhoneHealthPreferences {
	devicePubkey: string
	enabled: boolean
	readTypes: PhoneHealthRecordType[]
	writeTypes: PhoneHealthRecordType[]
	historyDays: number
	backgroundRead: boolean
	retentionDays: number
	updatedAt: number
	lastSyncAt: number | null
}

export interface StoredPhoneHealthRecord {
	record_key: string
	record_id: string
	device_pubkey: string
	record_type: PhoneHealthRecordType
	data_origin: string
	client_record_id: string | null
	client_record_version: number
	recording_method: number
	start_time: number
	end_time: number
	last_modified_at: number
	observed_at: number
	received_at: number
	source_is_clara: number
	payload_json: string
}

export interface PhoneHealthRecordStat {
	record_type: PhoneHealthRecordType
	data_origin: string
	record_count: number
	first_time: number
	last_time: number
}

export interface PhoneHealthNumericStat {
	record_type: PhoneHealthRecordType
	data_origin: string
	metric: string
	sample_count: number
	minimum: number
	maximum: number
	average: number
}

export interface PhoneHealthRecordFilters {
	types?: PhoneHealthRecordType[]
	since?: number
	until?: number
	origin?: string
}

interface PreferenceRow {
	device_pubkey: string
	enabled: number
	read_types_json: string
	write_types_json: string
	history_days: number
	background_read: number
	retention_days: number
	updated_at: number
	last_sync_at: number | null
}

const MAX_DEVICE_KEY = 1_024
const MAX_RECORD_ID = 256
const MAX_ORIGIN = 300
const MAX_CLIENT_RECORD_ID = 300
const MAX_BATCH_CHANGES = 50
const MAX_RECORD_BYTES = 2 * 1024 * 1024
const MAX_BATCH_BYTES = 8 * 1024 * 1024
const MAX_CLOCK_SKEW_MS = 5 * 60_000
const MAX_JSON_DEPTH = 8
const MAX_JSON_ARRAY = 20_000
const MAX_JSON_KEYS = 500
const MAX_JSON_STRING = 16_000
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const RECORD_TYPES = new Set<string>(PHONE_HEALTH_RECORDS.map((record) => record.id))
const HISTORY_DAYS = new Set<number>(PHONE_HEALTH_HISTORY_DAYS)

function targetDb(db?: DatabaseType): DatabaseType {
	return db ?? getUserStateHandle().db
}

function hasInvalidControl(value: string): boolean {
	for (const character of value) {
		const code = character.charCodeAt(0)
		if (code === 0x7f || code < 0x20) return true
	}
	return false
}

function hasInvalidJsonControl(value: string): boolean {
	for (const character of value) {
		const code = character.charCodeAt(0)
		if (code === 0x7f || (code < 0x20 && code !== 0x09 && code !== 0x0a && code !== 0x0d)) return true
	}
	return false
}

function rejectUnknownFields(value: Record<string, unknown>, allowed: readonly string[], error: string): void {
	const approved = new Set(allowed)
	if (Object.keys(value).some((key) => !approved.has(key))) throw new Error(error)
}

function boundedString(value: unknown, max: number, error: string): string {
	if (typeof value !== "string") throw new Error(error)
	const clean = value.trim()
	if (!clean || clean.length > max || hasInvalidControl(clean)) throw new Error(error)
	return clean
}

function optionalBoundedString(value: unknown, max: number, error: string): string | null {
	if (value === null || value === undefined || value === "") return null
	return boundedString(value, max, error)
}

function deviceKey(value: string): string {
	const clean = value.trim()
	if (clean.length < 16 || clean.length > MAX_DEVICE_KEY || hasInvalidControl(clean)) {
		throw new Error("device_identity_invalid")
	}
	return clean
}

function safeInteger(value: unknown, error: string, min = 0): number {
	if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min) throw new Error(error)
	return value
}

function positiveTimestamp(value: unknown, error: string): number {
	return safeInteger(value, error, 1)
}

function requiredBoolean(value: unknown, error: string): boolean {
	if (typeof value !== "boolean") throw new Error(error)
	return value
}

function recordTypes(value: unknown, field: string): PhoneHealthRecordType[] {
	if (!Array.isArray(value) || value.length > RECORD_TYPES.size) throw new Error(`health_${field}_invalid`)
	const result = value.map((type) => {
		if (typeof type !== "string" || !RECORD_TYPES.has(type)) throw new Error(`health_${field}_invalid`)
		return type as PhoneHealthRecordType
	})
	if (new Set(result).size !== result.length) throw new Error(`health_${field}_duplicate`)
	return result.sort()
}

function publicPreferences(row?: PreferenceRow): PhoneHealthPreferences {
	return {
		devicePubkey: row?.device_pubkey ?? "",
		enabled: row?.enabled === 1,
		readTypes: row ? (JSON.parse(row.read_types_json) as PhoneHealthRecordType[]) : [],
		writeTypes: row ? (JSON.parse(row.write_types_json) as PhoneHealthRecordType[]) : [],
		historyDays: row?.history_days ?? 30,
		backgroundRead: row?.background_read === 1,
		retentionDays: row?.retention_days ?? 365,
		updatedAt: row?.updated_at ?? 0,
		lastSyncAt: row?.last_sync_at ?? null,
	}
}

export function phoneHealthPreferences(devicePubkey: string, db?: DatabaseType): PhoneHealthPreferences {
	const device = deviceKey(devicePubkey)
	const row = targetDb(db).prepare(`SELECT * FROM phone_health_preferences WHERE device_pubkey = ?`).get(device) as
		| PreferenceRow
		| undefined
	return { ...publicPreferences(row), devicePubkey: device }
}

export function configurePhoneHealth(
	payload: Record<string, unknown>,
	devicePubkey: string,
	now = Date.now(),
	db?: DatabaseType,
): PhoneHealthPreferences & { pruned: number } {
	const target = targetDb(db)
	const device = deviceKey(devicePubkey)
	rejectUnknownFields(
		payload,
		["enabled", "readTypes", "writeTypes", "historyDays", "backgroundRead", "retentionDays", "updatedAt"],
		"health_configuration_field_unknown",
	)
	const enabled = requiredBoolean(payload.enabled, "health_enabled_invalid")
	const readTypes = recordTypes(payload.readTypes, "read_types")
	const writeTypes = recordTypes(payload.writeTypes, "write_types")
	const historyDays = safeInteger(payload.historyDays, "health_history_days_invalid", 1)
	if (!HISTORY_DAYS.has(historyDays)) throw new Error("health_history_days_invalid")
	const backgroundRead = requiredBoolean(payload.backgroundRead, "health_background_read_invalid")
	if (backgroundRead && (!enabled || readTypes.length === 0)) throw new Error("health_background_read_without_scope")
	if (!enabled && (readTypes.length > 0 || writeTypes.length > 0)) throw new Error("health_disabled_with_scope")
	const retentionDays = safeInteger(payload.retentionDays, "health_retention_days_invalid", 1)
	if (retentionDays > 3650) throw new Error("health_retention_days_invalid")
	const updatedAt = positiveTimestamp(payload.updatedAt, "health_updated_at_invalid")
	if (updatedAt > now + MAX_CLOCK_SKEW_MS) throw new Error("health_updated_at_future")
	const current = phoneHealthPreferences(device, target)
	if (current.updatedAt > updatedAt) return { ...current, pruned: 0 }
	if (current.updatedAt === updatedAt && current.updatedAt !== 0) {
		const unchanged =
			current.enabled === enabled &&
			JSON.stringify(current.readTypes) === JSON.stringify(readTypes) &&
			JSON.stringify(current.writeTypes) === JSON.stringify(writeTypes) &&
			current.historyDays === historyDays &&
			current.backgroundRead === backgroundRead &&
			current.retentionDays === retentionDays
		if (!unchanged) throw new Error("health_configuration_revision_conflict")
		return { ...current, pruned: 0 }
	}
	const removedTypes = current.readTypes.filter((type) => !readTypes.includes(type))
	let pruned = 0
	target.transaction(() => {
		target
			.prepare(
				`INSERT INTO phone_health_preferences
				 (device_pubkey, enabled, read_types_json, write_types_json, history_days, background_read,
				  retention_days, updated_at, last_sync_at)
				 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
				 ON CONFLICT(device_pubkey) DO UPDATE SET
				 enabled = excluded.enabled,
				 read_types_json = excluded.read_types_json,
				 write_types_json = excluded.write_types_json,
				 history_days = excluded.history_days,
				 background_read = excluded.background_read,
				 retention_days = excluded.retention_days,
				 updated_at = excluded.updated_at`,
			)
			.run(
				device,
				enabled ? 1 : 0,
				JSON.stringify(readTypes),
				JSON.stringify(writeTypes),
				historyDays,
				backgroundRead ? 1 : 0,
				retentionDays,
				updatedAt,
				current.lastSyncAt,
			)
		if (removedTypes.length > 0) {
			const placeholders = removedTypes.map(() => "?").join(",")
			pruned += target
				.prepare(
					`DELETE FROM phone_health_records WHERE device_pubkey = ? AND record_type IN (${placeholders})`,
				)
				.run(device, ...removedTypes).changes
		}
		pruned += target
			.prepare(`DELETE FROM phone_health_records WHERE device_pubkey = ? AND end_time < ?`)
			.run(device, now - retentionDays * 86_400_000).changes
	})()
	return { ...phoneHealthPreferences(device, target), pruned }
}

function jsonValue(value: unknown, depth = 0): unknown {
	if (depth > MAX_JSON_DEPTH) throw new Error("health_values_too_deep")
	if (value === null || typeof value === "boolean" || typeof value === "string") {
		if (typeof value === "string" && (value.length > MAX_JSON_STRING || hasInvalidJsonControl(value))) {
			throw new Error("health_values_string_invalid")
		}
		return value
	}
	if (typeof value === "number") {
		if (!Number.isFinite(value)) throw new Error("health_values_number_invalid")
		return value
	}
	if (Array.isArray(value)) {
		if (value.length > MAX_JSON_ARRAY) throw new Error("health_values_array_too_large")
		return value.map((item) => jsonValue(item, depth + 1))
	}
	if (typeof value === "object" && value !== null) {
		const entries = Object.entries(value)
		if (entries.length > MAX_JSON_KEYS) throw new Error("health_values_object_too_large")
		const output: Record<string, unknown> = {}
		for (const [key, item] of entries) {
			if (!/^[a-z][A-Za-z0-9]{0,79}$/.test(key)) throw new Error("health_values_key_invalid")
			output[key] = jsonValue(item, depth + 1)
		}
		return output
	}
	throw new Error("health_values_invalid")
}

interface NormalizedHealthRecord {
	recordId: string
	recordType: PhoneHealthRecordType
	dataOriginPackage: string
	clientRecordId: string | null
	clientRecordVersion: number
	recordingMethod: number
	startTime: number
	endTime: number
	lastModifiedAt: number
	observedAt: number
	payload: Record<string, unknown>
}

function optionalZoneOffset(value: unknown, error: string): number | null {
	if (value === undefined || value === null) return null
	if (typeof value !== "number" || !Number.isSafeInteger(value) || value < -64_800 || value > 64_800) {
		throw new Error(error)
	}
	return value
}

function normalizedDevice(value: unknown): Record<string, unknown> {
	if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("health_device_invalid")
	const device = value as Record<string, unknown>
	rejectUnknownFields(device, ["manufacturer", "model", "type"], "health_device_field_unknown")
	const output: Record<string, unknown> = {}
	for (const field of ["manufacturer", "model"] as const) {
		const clean = optionalBoundedString(device[field], 300, `health_device_${field}_invalid`)
		if (clean) output[field] = clean
	}
	if (device.type !== undefined && device.type !== null) {
		const type = safeInteger(device.type, "health_device_type_invalid")
		if (type > 1_000) throw new Error("health_device_type_invalid")
		output.type = type
	}
	return output
}

function normalizedRecord(value: unknown, now: number): NormalizedHealthRecord {
	if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("health_record_invalid")
	const row = value as Record<string, unknown>
	const allowed = [
		"schemaVersion",
		"recordId",
		"recordType",
		"dataOriginPackage",
		"clientRecordId",
		"clientRecordVersion",
		"recordingMethod",
		"lastModifiedAt",
		"observedAt",
		"time",
		"startTime",
		"endTime",
		"zoneOffsetSeconds",
		"startZoneOffsetSeconds",
		"endZoneOffsetSeconds",
		"device",
		"values",
	] as const
	rejectUnknownFields(row, allowed, "health_record_field_unknown")
	if (row.schemaVersion !== 1) throw new Error("health_record_schema_invalid")
	const definition = phoneHealthRecordDefinition(row.recordType)
	if (!definition) throw new Error("health_record_type_invalid")
	const recordId = boundedString(row.recordId, MAX_RECORD_ID, "health_record_id_invalid")
	const dataOriginPackage = boundedString(row.dataOriginPackage, MAX_ORIGIN, "health_data_origin_invalid")
	const clientRecordId = optionalBoundedString(
		row.clientRecordId,
		MAX_CLIENT_RECORD_ID,
		"health_client_record_id_invalid",
	)
	const clientRecordVersion = safeInteger(row.clientRecordVersion ?? 0, "health_client_record_version_invalid")
	const recordingMethod = safeInteger(row.recordingMethod ?? 0, "health_recording_method_invalid")
	if (recordingMethod > 100) throw new Error("health_recording_method_invalid")
	const lastModifiedAt = positiveTimestamp(row.lastModifiedAt, "health_last_modified_at_invalid")
	const observedAt = positiveTimestamp(row.observedAt, "health_observed_at_invalid")
	if (lastModifiedAt > now + MAX_CLOCK_SKEW_MS || observedAt > now + MAX_CLOCK_SKEW_MS) {
		throw new Error("health_record_timestamp_future")
	}
	let startTime: number
	let endTime: number
	if (definition.temporal === "instant") {
		if (
			row.startTime !== undefined ||
			row.endTime !== undefined ||
			row.startZoneOffsetSeconds !== undefined ||
			row.endZoneOffsetSeconds !== undefined
		) {
			throw new Error("health_temporal_fields_invalid")
		}
		startTime = positiveTimestamp(row.time, "health_time_invalid")
		endTime = startTime
		optionalZoneOffset(row.zoneOffsetSeconds, "health_zone_offset_invalid")
	} else {
		if (row.time !== undefined || row.zoneOffsetSeconds !== undefined)
			throw new Error("health_temporal_fields_invalid")
		startTime = positiveTimestamp(row.startTime, "health_start_time_invalid")
		endTime = positiveTimestamp(row.endTime, "health_end_time_invalid")
		if (endTime < startTime) throw new Error("health_time_range_invalid")
		optionalZoneOffset(row.startZoneOffsetSeconds, "health_start_zone_offset_invalid")
		optionalZoneOffset(row.endZoneOffsetSeconds, "health_end_zone_offset_invalid")
	}
	const boundedValues = jsonValue(row.values ?? {}) as Record<string, unknown>
	const canonical = normalizePhoneHealthWrite(
		{
			recordType: definition.id as PhoneHealthRecordType,
			values: boundedValues,
			...(definition.temporal === "instant" ? { time: startTime } : { startTime, endTime }),
		},
		now,
	)
	const payload = { ...row, values: canonical.values } as Record<string, unknown>
	if (row.device !== undefined) payload.device = normalizedDevice(row.device)
	const encoded = JSON.stringify(payload)
	if (Buffer.byteLength(encoded, "utf8") > MAX_RECORD_BYTES) throw new Error("health_record_too_large")
	return {
		recordId,
		recordType: definition.id as PhoneHealthRecordType,
		dataOriginPackage,
		clientRecordId,
		clientRecordVersion,
		recordingMethod,
		startTime,
		endTime,
		lastModifiedAt,
		observedAt,
		payload,
	}
}

function recordKey(device: string, type: PhoneHealthRecordType, recordId: string): string {
	return createHash("sha256").update(`${device}\n${type}\n${recordId}`).digest("hex")
}

function batchId(value: unknown): string {
	const id = boundedString(value, 36, "health_batch_id_invalid").toLowerCase()
	if (!UUID.test(id)) throw new Error("health_batch_id_invalid")
	return id
}

export function upsertPhoneHealthBatch(
	payload: Record<string, unknown>,
	devicePubkey: string,
	now = Date.now(),
	db?: DatabaseType,
): { batchId: string; upserted: number; deleted: number; pruned: number; lastSyncAt: number } {
	const target = targetDb(db)
	const device = deviceKey(devicePubkey)
	rejectUnknownFields(payload, ["batchId", "observedAt", "changes"], "health_batch_field_unknown")
	const id = batchId(payload.batchId)
	const observedAt = positiveTimestamp(payload.observedAt, "health_batch_observed_at_invalid")
	if (observedAt > now + MAX_CLOCK_SKEW_MS) throw new Error("health_batch_observed_at_future")
	if (!Array.isArray(payload.changes) || payload.changes.length > MAX_BATCH_CHANGES) {
		throw new Error("health_batch_changes_invalid")
	}
	const changes = payload.changes
	const digest = createHash("sha256").update(JSON.stringify(changes)).digest("hex")
	if (Buffer.byteLength(JSON.stringify(payload), "utf8") > MAX_BATCH_BYTES) throw new Error("health_batch_too_large")
	const previous = target
		.prepare(`SELECT digest, result_json FROM phone_health_batches WHERE device_pubkey = ? AND batch_id = ?`)
		.get(device, id) as { digest: string; result_json: string } | undefined
	if (previous) {
		if (previous.digest !== digest) throw new Error("health_batch_replay_mismatch")
		return JSON.parse(previous.result_json) as ReturnType<typeof upsertPhoneHealthBatch>
	}
	const preferences = phoneHealthPreferences(device, target)
	if (!preferences.enabled) throw new Error("health_sync_not_enabled")
	const approved = new Set(preferences.readTypes)
	let upserted = 0
	let deleted = 0
	let pruned = 0
	let result!: ReturnType<typeof upsertPhoneHealthBatch>
	target.transaction(() => {
		for (const changeValue of changes) {
			if (!changeValue || typeof changeValue !== "object" || Array.isArray(changeValue)) {
				throw new Error("health_change_invalid")
			}
			const change = changeValue as Record<string, unknown>
			if (change.kind === "upsert") {
				rejectUnknownFields(change, ["kind", "record"], "health_change_field_unknown")
				if (!change.record || typeof change.record !== "object" || Array.isArray(change.record)) {
					throw new Error("health_record_invalid")
				}
				const requestedDefinition = phoneHealthRecordDefinition(
					(change.record as Record<string, unknown>).recordType,
				)
				if (!requestedDefinition) throw new Error("health_record_type_invalid")
				if (!approved.has(requestedDefinition.id as PhoneHealthRecordType)) {
					throw new Error("health_record_type_not_approved")
				}
				const record = normalizedRecord(change.record, now)
				if (record.endTime < now - preferences.historyDays * 86_400_000) {
					throw new Error("health_record_outside_approved_history")
				}
				const encoded = JSON.stringify(record.payload)
				const write = target
					.prepare(
						`INSERT INTO phone_health_records
						 (record_key, record_id, device_pubkey, record_type, data_origin, client_record_id,
						  client_record_version, recording_method, start_time, end_time, last_modified_at,
						  observed_at, received_at, source_is_clara, payload_json)
						 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
						 ON CONFLICT(device_pubkey, record_type, record_id) DO UPDATE SET
						 data_origin = excluded.data_origin,
						 client_record_id = excluded.client_record_id,
						 client_record_version = excluded.client_record_version,
						 recording_method = excluded.recording_method,
						 start_time = excluded.start_time,
						 end_time = excluded.end_time,
						 last_modified_at = excluded.last_modified_at,
						 observed_at = excluded.observed_at,
						 received_at = excluded.received_at,
						 source_is_clara = excluded.source_is_clara,
						 payload_json = excluded.payload_json
						 WHERE excluded.last_modified_at >= phone_health_records.last_modified_at`,
					)
					.run(
						recordKey(device, record.recordType, record.recordId),
						record.recordId,
						device,
						record.recordType,
						record.dataOriginPackage,
						record.clientRecordId,
						record.clientRecordVersion,
						record.recordingMethod,
						record.startTime,
						record.endTime,
						record.lastModifiedAt,
						record.observedAt,
						now,
						record.dataOriginPackage === "clara.app" ? 1 : 0,
						encoded,
					)
				upserted += write.changes
			} else if (change.kind === "delete") {
				rejectUnknownFields(change, ["kind", "recordId", "recordType"], "health_change_field_unknown")
				const recordId = boundedString(change.recordId, MAX_RECORD_ID, "health_record_id_invalid")
				const definition = phoneHealthRecordDefinition(change.recordType)
				if (!definition) throw new Error("health_record_type_invalid")
				if (!approved.has(definition.id as PhoneHealthRecordType))
					throw new Error("health_record_type_not_approved")
				deleted += target
					.prepare(
						`DELETE FROM phone_health_records WHERE device_pubkey = ? AND record_type = ? AND record_id = ?`,
					)
					.run(device, definition.id, recordId).changes
			} else {
				throw new Error("health_change_kind_invalid")
			}
		}
		pruned = target
			.prepare(`DELETE FROM phone_health_records WHERE device_pubkey = ? AND end_time < ?`)
			.run(device, now - preferences.retentionDays * 86_400_000).changes
		const lastSyncAt = Math.max(preferences.lastSyncAt ?? 0, observedAt)
		target
			.prepare(`UPDATE phone_health_preferences SET last_sync_at = ? WHERE device_pubkey = ?`)
			.run(lastSyncAt, device)
		result = { batchId: id, upserted, deleted, pruned, lastSyncAt }
		target
			.prepare(
				`INSERT INTO phone_health_batches
				 (device_pubkey, batch_id, digest, change_count, received_at, result_json)
				 VALUES (?, ?, ?, ?, ?, ?)`,
			)
			.run(device, id, digest, changes.length, now, JSON.stringify(result))
	})()
	return result
}

export function purgePhoneHealth(
	payload: Record<string, unknown>,
	devicePubkey: string,
	db?: DatabaseType,
): { records: number; batches: number; preferences: number } {
	const target = targetDb(db)
	const device = deviceKey(devicePubkey)
	rejectUnknownFields(payload, ["scope", "types"], "health_purge_field_unknown")
	const scope = payload.scope
	if (scope !== "all" && scope !== "types") throw new Error("health_purge_scope_invalid")
	const types = scope === "types" ? recordTypes(payload.types, "purge_types") : []
	if (scope === "types" && types.length === 0) throw new Error("health_purge_types_invalid")
	let records = 0
	let batches = 0
	let preferences = 0
	target.transaction(() => {
		if (scope === "all") {
			records = target.prepare(`DELETE FROM phone_health_records WHERE device_pubkey = ?`).run(device).changes
			batches = target.prepare(`DELETE FROM phone_health_batches WHERE device_pubkey = ?`).run(device).changes
			preferences = target
				.prepare(`DELETE FROM phone_health_preferences WHERE device_pubkey = ?`)
				.run(device).changes
		} else {
			const placeholders = types.map(() => "?").join(",")
			records = target
				.prepare(
					`DELETE FROM phone_health_records WHERE device_pubkey = ? AND record_type IN (${placeholders})`,
				)
				.run(device, ...types).changes
		}
	})()
	return { records, batches, preferences }
}

export function purgePhoneHealthForDevice(devicePubkey: string, db?: DatabaseType) {
	return purgePhoneHealth({ scope: "all" }, devicePubkey, db)
}

export function listPhoneHealthRecords(
	filters: PhoneHealthRecordFilters & { limit?: number },
	devicePubkey: string,
	db?: DatabaseType,
): StoredPhoneHealthRecord[] {
	const device = deviceKey(devicePubkey)
	const limit = filters.limit ?? 100
	if (!Number.isSafeInteger(limit) || limit < 1 || limit > 500) throw new Error("health_limit_invalid")
	const { clauses, values } = phoneHealthFilterSql(filters, device)
	values.push(limit)
	return targetDb(db)
		.prepare(
			`SELECT * FROM phone_health_records WHERE ${clauses.join(" AND ")}
			 ORDER BY end_time DESC, last_modified_at DESC, record_key LIMIT ?`,
		)
		.all(...values) as StoredPhoneHealthRecord[]
}

function phoneHealthFilterSql(
	filters: PhoneHealthRecordFilters,
	device: string,
	columnPrefix = "",
): { clauses: string[]; values: unknown[] } {
	const clauses = [`${columnPrefix}device_pubkey = ?`]
	const values: unknown[] = [device]
	if (filters.types?.length) {
		const types = recordTypes(filters.types, "query_types")
		clauses.push(`${columnPrefix}record_type IN (${types.map(() => "?").join(",")})`)
		values.push(...types)
	}
	if (filters.since !== undefined) {
		clauses.push(`${columnPrefix}end_time >= ?`)
		values.push(positiveTimestamp(filters.since, "health_since_invalid"))
	}
	if (filters.until !== undefined) {
		clauses.push(`${columnPrefix}start_time <= ?`)
		values.push(positiveTimestamp(filters.until, "health_until_invalid"))
	}
	if (filters.since !== undefined && filters.until !== undefined && filters.since > filters.until) {
		throw new Error("health_time_range_invalid")
	}
	if (filters.origin) {
		clauses.push(`${columnPrefix}data_origin = ?`)
		values.push(boundedString(filters.origin, MAX_ORIGIN, "health_origin_invalid"))
	}
	return { clauses, values }
}

export function phoneHealthRecordStats(
	filters: PhoneHealthRecordFilters,
	devicePubkey: string,
	db?: DatabaseType,
): PhoneHealthRecordStat[] {
	const device = deviceKey(devicePubkey)
	const { clauses, values } = phoneHealthFilterSql(filters, device)
	return targetDb(db)
		.prepare(
			`SELECT record_type, data_origin, COUNT(*) AS record_count,
			        MIN(start_time) AS first_time, MAX(end_time) AS last_time
			 FROM phone_health_records
			 WHERE ${clauses.join(" AND ")}
			 GROUP BY record_type, data_origin
			 ORDER BY record_type, data_origin`,
		)
		.all(...values) as PhoneHealthRecordStat[]
}

export function phoneHealthNumericStats(
	filters: PhoneHealthRecordFilters,
	devicePubkey: string,
	db?: DatabaseType,
): PhoneHealthNumericStat[] {
	const device = deviceKey(devicePubkey)
	const { clauses, values } = phoneHealthFilterSql(filters, device, "r.")
	return targetDb(db)
		.prepare(
			`SELECT r.record_type, r.data_origin, CAST(j.key AS TEXT) AS metric,
			        COUNT(*) AS sample_count, MIN(j.atom) AS minimum,
			        MAX(j.atom) AS maximum, AVG(j.atom) AS average
			 FROM phone_health_records AS r, json_tree(r.payload_json, '$.values') AS j
			 WHERE ${clauses.join(" AND ")}
			   AND j.type IN ('integer', 'real')
			   AND typeof(j.key) = 'text'
			   AND j.key NOT IN ('time', 'startTime', 'endTime')
			 GROUP BY r.record_type, r.data_origin, CAST(j.key AS TEXT)
			 ORDER BY r.record_type, r.data_origin, metric`,
		)
		.all(...values) as PhoneHealthNumericStat[]
}
