import type { Database as DatabaseType } from "better-sqlite3"
import { canonicalJsonLoose } from "@clara/pipe"
import type { AutomationEvent, AutomationEventObservation } from "./evaluator"

export interface AutomationEventOutboxEntry {
	event: AutomationEvent
	createdAt: number
	attempts: number
	nextAttemptAt: number
	lastError: string | null
}

interface AutomationEventOutboxRow {
	event_id: string
	event_json: string
	created_at: number
	delivered_at: number | null
	attempts: number
	next_attempt_at: number
	last_error: string | null
}

type WakeListener = () => void

const wakeListeners = new Set<WakeListener>()
const EVENT_KINDS = new Set([
	"time",
	"calendar",
	"todo",
	"notification",
	"location",
	"activity",
	"charging",
	"connectivity",
	"health",
	"clara",
])
const MAX_EVENT_BYTES = 256 * 1_024
const MAX_EVENT_ID = 200
const MAX_DEVICE_KEY = 1_024
const MAX_LINEAGE_DEPTH = 8
const MAX_OBSERVATION_SOURCE = 100
const MAX_DELETION_CATEGORY = 100
const MAX_OBSERVATION_RETENTION_DAYS = 3_650
const MAX_ERROR = 1_000
const MAX_ATTEMPTS = 1_000_000

export function ensureAutomationEventOutbox(db: DatabaseType): void {
	db.exec(`
		CREATE TABLE IF NOT EXISTS automation_event_outbox (
		  event_id TEXT PRIMARY KEY,
		  event_json TEXT NOT NULL CHECK(json_valid(event_json)),
		  created_at INTEGER NOT NULL,
		  delivered_at INTEGER,
		  attempts INTEGER NOT NULL DEFAULT 0 CHECK(attempts >= 0),
		  next_attempt_at INTEGER NOT NULL,
		  last_error TEXT
		);
		CREATE INDEX IF NOT EXISTS idx_automation_event_outbox_pending
		  ON automation_event_outbox(delivered_at, next_attempt_at, created_at, event_id);
	`)
}

/** Enqueue within the caller's current SQLite transaction. Replaying an
 * identical event is harmless; reusing an id for different content is not. */
export function enqueueAutomationEvent(db: DatabaseType, input: AutomationEvent, createdAt = Date.now()): boolean {
	ensureAutomationEventOutbox(db)
	const event = normalizedOutboxEvent(input)
	const encoded = canonicalJsonLoose(event)
	if (Buffer.byteLength(encoded, "utf8") > MAX_EVENT_BYTES) throw new Error("automation_event_too_large")
	if (!Number.isSafeInteger(createdAt) || createdAt < 0) throw new Error("automation_event_created_at_invalid")
	const existing = db.prepare(`SELECT event_json FROM automation_event_outbox WHERE event_id = ?`).get(event.id) as
		| { event_json: string }
		| undefined
	if (existing) {
		if (existing.event_json !== encoded) throw new Error("automation_event_id_conflict")
		return false
	}
	db.prepare(
		`INSERT INTO automation_event_outbox
		 (event_id, event_json, created_at, delivered_at, attempts, next_attempt_at, last_error)
		 VALUES (?, ?, ?, NULL, 0, ?, NULL)`,
	).run(event.id, encoded, createdAt, createdAt)
	queueMicrotask(notifyWakeListeners)
	return true
}

export function pendingAutomationEvents(db: DatabaseType, now = Date.now(), limit = 100): AutomationEventOutboxEntry[] {
	ensureAutomationEventOutbox(db)
	if (!Number.isSafeInteger(now) || now < 0) throw new Error("automation_event_time_invalid")
	if (!Number.isSafeInteger(limit) || limit < 1 || limit > 500) throw new Error("automation_event_limit_invalid")
	const rows = db
		.prepare(
			`SELECT * FROM automation_event_outbox
			 WHERE delivered_at IS NULL AND next_attempt_at <= ?
			 ORDER BY created_at ASC, event_id ASC
			 LIMIT ?`,
		)
		.all(now, limit) as AutomationEventOutboxRow[]
	return rows.map(mapEntry)
}

export function hasAutomationEvent(db: DatabaseType, eventId: string): boolean {
	ensureAutomationEventOutbox(db)
	const id = boundedText(eventId, MAX_EVENT_ID, "automation_event_id_invalid")
	return db.prepare(`SELECT 1 FROM automation_event_outbox WHERE event_id = ?`).get(id) !== undefined
}

export function nextAutomationEventAttemptAt(db: DatabaseType): number | null {
	ensureAutomationEventOutbox(db)
	const row = db
		.prepare(
			`SELECT MIN(next_attempt_at) AS next_attempt_at
			 FROM automation_event_outbox
			 WHERE delivered_at IS NULL`,
		)
		.get() as { next_attempt_at: number | null }
	return row.next_attempt_at
}

export function markAutomationEventDelivered(db: DatabaseType, eventId: string, deliveredAt = Date.now()): boolean {
	if (!Number.isSafeInteger(deliveredAt) || deliveredAt < 0) throw new Error("automation_event_time_invalid")
	return (
		db
			.prepare(
				`UPDATE automation_event_outbox
				 SET delivered_at = ?, last_error = NULL
				 WHERE event_id = ? AND delivered_at IS NULL`,
			)
			.run(deliveredAt, boundedText(eventId, MAX_EVENT_ID, "automation_event_id_invalid")).changes === 1
	)
}

export function markAutomationEventFailed(db: DatabaseType, eventId: string, error: string, now = Date.now()): number {
	if (!Number.isSafeInteger(now) || now < 0) throw new Error("automation_event_time_invalid")
	const id = boundedText(eventId, MAX_EVENT_ID, "automation_event_id_invalid")
	const row = db
		.prepare(`SELECT attempts FROM automation_event_outbox WHERE event_id = ? AND delivered_at IS NULL`)
		.get(id) as { attempts: number } | undefined
	if (!row) throw new Error("automation_event_not_pending")
	const attempts = Math.min(row.attempts + 1, MAX_ATTEMPTS)
	const nextAttemptAt = now + retryDelayMs(attempts)
	db.prepare(
		`UPDATE automation_event_outbox
		 SET attempts = ?, next_attempt_at = ?, last_error = ?
		 WHERE event_id = ? AND delivered_at IS NULL`,
	).run(attempts, nextAttemptAt, boundedText(error, MAX_ERROR, "automation_event_error_invalid"), id)
	return nextAttemptAt
}

export function pruneAutomationEventOutbox(db: DatabaseType, before: number): number {
	if (!Number.isSafeInteger(before) || before < 0) throw new Error("automation_event_time_invalid")
	return db
		.prepare(`DELETE FROM automation_event_outbox WHERE delivered_at IS NOT NULL AND delivered_at < ?`)
		.run(before).changes
}

/** Delete retained phone observations under the same device/category consent boundary. */
export function purgeAutomationEventObservations(
	db: DatabaseType,
	devicePubkey: string,
	categories: ReadonlySet<string>,
): number {
	ensureAutomationEventOutbox(db)
	const device = boundedText(devicePubkey, MAX_DEVICE_KEY, "automation_event_device_invalid")
	const normalized = [...categories].map((category) =>
		boundedText(category, MAX_DELETION_CATEGORY, "automation_event_observation_deletion_invalid"),
	)
	if (normalized.length < 1 || normalized.length > 20 || new Set(normalized).size !== normalized.length) {
		throw new Error("automation_event_observation_deletion_invalid")
	}
	const placeholders = normalized.map(() => "?").join(", ")
	return db
		.prepare(
			`DELETE FROM automation_event_outbox
			 WHERE json_extract(event_json, '$.devicePubkey') = ?
			   AND json_extract(event_json, '$.observation.deletionCategory') IN (${placeholders})`,
		)
		.run(device, ...normalized).changes
}

export function purgeAutomationHealthObservations(
	db: DatabaseType,
	devicePubkey: string,
	recordTypes: ReadonlySet<string>,
): number {
	ensureAutomationEventOutbox(db)
	const device = boundedText(devicePubkey, MAX_DEVICE_KEY, "automation_event_device_invalid")
	const normalized = [...recordTypes].map((type) => boundedText(type, 100, "automation_health_record_type_invalid"))
	if (normalized.length < 1 || normalized.length > 100 || new Set(normalized).size !== normalized.length) {
		throw new Error("automation_health_record_type_invalid")
	}
	const placeholders = normalized.map(() => "?").join(", ")
	return db
		.prepare(
			`DELETE FROM automation_event_outbox
			 WHERE json_extract(event_json, '$.devicePubkey') = ?
			   AND json_extract(event_json, '$.observation.deletionCategory') = 'health'
			   AND json_extract(event_json, '$.payload.recordType') IN (${placeholders})`,
		)
		.run(device, ...normalized).changes
}

export function purgePhoneAutomationObservationsForDevice(db: DatabaseType, devicePubkey: string): number {
	return purgeAutomationEventObservations(
		db,
		devicePubkey,
		new Set(["notifications", "location", "activity", "device_state", "health"]),
	)
}

export function subscribeAutomationEventWake(listener: WakeListener): () => void {
	wakeListeners.add(listener)
	return () => wakeListeners.delete(listener)
}

export function normalizedOutboxEvent(input: AutomationEvent): AutomationEvent {
	if (!input || typeof input !== "object") throw new Error("automation_event_invalid")
	const id = boundedText(input.id, MAX_EVENT_ID, "automation_event_id_invalid")
	if (!EVENT_KINDS.has(input.kind)) throw new Error("automation_event_kind_invalid")
	if (!Number.isSafeInteger(input.occurredAt) || input.occurredAt < 0) {
		throw new Error("automation_event_time_invalid")
	}
	if (!input.payload || typeof input.payload !== "object" || Array.isArray(input.payload)) {
		throw new Error("automation_event_payload_invalid")
	}
	const devicePubkey =
		input.devicePubkey === undefined
			? undefined
			: boundedText(input.devicePubkey, MAX_DEVICE_KEY, "automation_event_device_invalid")
	const targetRuleId =
		input.targetRuleId === undefined
			? undefined
			: boundedText(input.targetRuleId, MAX_EVENT_ID, "automation_event_target_invalid")
	const lineageRuleIds = input.lineageRuleIds?.map((lineageId) =>
		boundedText(lineageId, MAX_EVENT_ID, "automation_event_lineage_invalid"),
	)
	if (
		lineageRuleIds &&
		(lineageRuleIds.length > MAX_LINEAGE_DEPTH || new Set(lineageRuleIds).size !== lineageRuleIds.length)
	) {
		throw new Error("automation_event_lineage_invalid")
	}
	const observation = normalizeObservation(input.observation)
	if (observation && !devicePubkey) throw new Error("automation_event_observation_device_required")
	return {
		id,
		kind: input.kind,
		occurredAt: input.occurredAt,
		payload: structuredClone(input.payload),
		...(devicePubkey ? { devicePubkey } : {}),
		...(targetRuleId ? { targetRuleId } : {}),
		...(lineageRuleIds?.length ? { lineageRuleIds } : {}),
		...(observation ? { observation } : {}),
	}
}

function normalizeObservation(value: unknown): AutomationEventObservation | null {
	if (value === undefined) return null
	if (!value || typeof value !== "object" || Array.isArray(value)) {
		throw new Error("automation_event_observation_invalid")
	}
	const raw = value as Record<string, unknown>
	if (raw.schemaVersion !== 1) throw new Error("automation_event_observation_schema_invalid")
	if (!Number.isSafeInteger(raw.observedAt) || (raw.observedAt as number) < 0) {
		throw new Error("automation_event_observation_time_invalid")
	}
	if (
		!Number.isSafeInteger(raw.retentionDays) ||
		(raw.retentionDays as number) < 1 ||
		(raw.retentionDays as number) > MAX_OBSERVATION_RETENTION_DAYS
	) {
		throw new Error("automation_event_observation_retention_invalid")
	}
	if (raw.sensitivity !== "standard" && raw.sensitivity !== "personal" && raw.sensitivity !== "sensitive") {
		throw new Error("automation_event_observation_sensitivity_invalid")
	}
	if (raw.deletionPolicy !== "category_purge") {
		throw new Error("automation_event_observation_deletion_invalid")
	}
	return {
		schemaVersion: 1,
		source: boundedText(raw.source, MAX_OBSERVATION_SOURCE, "automation_event_observation_source_invalid"),
		sourceEventId: boundedText(raw.sourceEventId, MAX_EVENT_ID, "automation_event_observation_source_id_invalid"),
		observedAt: raw.observedAt as number,
		sensitivity: raw.sensitivity,
		retentionDays: raw.retentionDays as number,
		deletionPolicy: "category_purge",
		deletionCategory: boundedText(
			raw.deletionCategory,
			MAX_DELETION_CATEGORY,
			"automation_event_observation_deletion_invalid",
		),
	}
}

function mapEntry(row: AutomationEventOutboxRow): AutomationEventOutboxEntry {
	return {
		event: JSON.parse(row.event_json) as AutomationEvent,
		createdAt: row.created_at,
		attempts: row.attempts,
		nextAttemptAt: row.next_attempt_at,
		lastError: row.last_error,
	}
}

function retryDelayMs(attempts: number): number {
	return Math.min(60 * 60_000, 1_000 * 2 ** Math.min(attempts - 1, 12))
}

export function notifyWakeListeners(): void {
	for (const listener of wakeListeners) {
		try {
			listener()
		} catch {
			wakeListeners.delete(listener)
		}
	}
}

function boundedText(value: unknown, max: number, error: string): string {
	const text = typeof value === "string" ? value.trim() : ""
	if (!text || text.length > max || hasInvalidControl(text)) throw new Error(error)
	return text
}

function hasInvalidControl(value: string): boolean {
	for (const character of value) {
		const code = character.charCodeAt(0)
		if (code === 0x7f || (code <= 0x1f && code !== 0x09 && code !== 0x0a && code !== 0x0d)) return true
	}
	return false
}
