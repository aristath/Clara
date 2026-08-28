import type { Database as DatabaseType } from "better-sqlite3"
import { createHash } from "node:crypto"
import type { AutomationEvent, AutomationEventObservation } from "./evaluator"
import { enqueueAutomationEvent } from "./event-outbox"

const PHONE_EVENT_KINDS = ["notification", "location", "activity", "charging", "connectivity", "health"] as const
type PhoneEventKind = (typeof PHONE_EVENT_KINDS)[number]

const PHONE_EVENT_KIND_SET = new Set<string>(PHONE_EVENT_KINDS)
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const RULE_UUID = UUID
const MAX_BATCH_EVENTS = 100
const MAX_BATCH_BYTES = 4 * 1024 * 1024
const MAX_DEVICE_KEY = 1_024
const MAX_RETENTION_DAYS = 3_650
const MAX_LINEAGE_DEPTH = 8
const BATCH_KEYS = new Set(["schema_version", "events"])
const EVENT_KEYS = new Set([
	"id",
	"kind",
	"occurred_at",
	"observed_at",
	"payload",
	"lineage_rule_ids",
	"retention_days",
])

const OBSERVATION_POLICY: Record<
	PhoneEventKind,
	Pick<AutomationEventObservation, "source" | "sensitivity" | "deletionCategory">
> = {
	notification: {
		source: "android.notification_listener",
		sensitivity: "personal",
		deletionCategory: "notifications",
	},
	location: { source: "android.geofence", sensitivity: "sensitive", deletionCategory: "location" },
	activity: {
		source: "android.activity_recognition",
		sensitivity: "personal",
		deletionCategory: "activity",
	},
	charging: { source: "android.battery_receiver", sensitivity: "standard", deletionCategory: "device_state" },
	connectivity: {
		source: "android.connectivity_callback",
		sensitivity: "standard",
		deletionCategory: "device_state",
	},
	health: { source: "android.health_connect", sensitivity: "sensitive", deletionCategory: "health" },
}

export interface PhoneAutomationEventBatchResult {
	accepted: number
	duplicates: number
}

/**
 * Convert one authenticated Android event batch into trusted automation envelopes.
 * Device identity and observation policy are injected by Core, never accepted from
 * the phone. The SQLite transaction makes a batch all-or-nothing; stable device-
 * namespaced IDs make retries and cross-device uploads safe.
 */
export function enqueuePhoneAutomationEventBatch(
	input: Record<string, unknown>,
	devicePubkey: string,
	now = Date.now(),
	db: DatabaseType,
): PhoneAutomationEventBatchResult {
	const device = devicePubkey.trim()
	if (!device || device.length > MAX_DEVICE_KEY) throw new Error("device_pubkey_invalid")
	if (!Number.isSafeInteger(now) || now < 0) throw new Error("automation_event_created_at_invalid")
	assertExactKeys(input, BATCH_KEYS, "automation_event_batch_field_invalid")
	if (input.schema_version !== 1) throw new Error("automation_event_batch_schema_invalid")
	if (!Array.isArray(input.events) || input.events.length < 1 || input.events.length > MAX_BATCH_EVENTS) {
		throw new Error("automation_event_batch_invalid")
	}
	let encoded: string
	try {
		encoded = JSON.stringify(input)
	} catch {
		throw new Error("automation_event_batch_invalid")
	}
	if (Buffer.byteLength(encoded, "utf8") > MAX_BATCH_BYTES) throw new Error("automation_event_batch_too_large")

	const deviceNamespace = createHash("sha256").update(device).digest("hex")
	const events = input.events.map((raw) => phoneAutomationEvent(raw, device, deviceNamespace))
	return db.transaction(() => {
		let accepted = 0
		let duplicates = 0
		for (const event of events) {
			if (enqueueAutomationEvent(db, event, now)) accepted += 1
			else duplicates += 1
		}
		return { accepted, duplicates }
	})()
}

function phoneAutomationEvent(raw: unknown, device: string, deviceNamespace: string): AutomationEvent {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("automation_phone_event_invalid")
	const value = raw as Record<string, unknown>
	assertExactKeys(value, EVENT_KEYS, "automation_phone_event_field_invalid")
	const sourceEventId = typeof value.id === "string" ? value.id.trim().toLowerCase() : ""
	if (!UUID.test(sourceEventId)) throw new Error("automation_phone_event_id_invalid")
	if (typeof value.kind !== "string" || !PHONE_EVENT_KIND_SET.has(value.kind)) {
		throw new Error("automation_phone_event_kind_invalid")
	}
	const kind = value.kind as PhoneEventKind
	const occurredAt = safeTime(value.occurred_at, "automation_phone_event_time_invalid")
	const observedAt = safeTime(value.observed_at, "automation_phone_event_observed_at_invalid")
	if (observedAt < occurredAt) throw new Error("automation_phone_event_observed_at_invalid")
	if (!value.payload || typeof value.payload !== "object" || Array.isArray(value.payload)) {
		throw new Error("automation_phone_event_payload_invalid")
	}
	const retentionDays = value.retention_days
	if (
		!Number.isSafeInteger(retentionDays) ||
		(retentionDays as number) < 1 ||
		(retentionDays as number) > MAX_RETENTION_DAYS
	) {
		throw new Error("automation_phone_event_retention_invalid")
	}
	const lineageRuleIds = normalizeLineage(value.lineage_rule_ids)
	const policy = OBSERVATION_POLICY[kind]
	return {
		id: `phone:${deviceNamespace}:${sourceEventId}`,
		kind,
		occurredAt,
		payload: value.payload as Record<string, unknown>,
		devicePubkey: device,
		...(lineageRuleIds.length ? { lineageRuleIds } : {}),
		observation: {
			schemaVersion: 1,
			source: policy.source,
			sourceEventId,
			observedAt,
			sensitivity: policy.sensitivity,
			retentionDays: retentionDays as number,
			deletionPolicy: "category_purge",
			deletionCategory: policy.deletionCategory,
		},
	}
}

function normalizeLineage(value: unknown): string[] {
	if (value === undefined) return []
	if (!Array.isArray(value) || value.length > MAX_LINEAGE_DEPTH) {
		throw new Error("automation_phone_event_lineage_invalid")
	}
	const lineage = value.map((entry) => (typeof entry === "string" ? entry.trim().toLowerCase() : ""))
	if (lineage.some((id) => !RULE_UUID.test(id)) || new Set(lineage).size !== lineage.length) {
		throw new Error("automation_phone_event_lineage_invalid")
	}
	return lineage
}

function safeTime(value: unknown, error: string): number {
	if (!Number.isSafeInteger(value) || (value as number) < 0) throw new Error(error)
	return value as number
}

function assertExactKeys(value: Record<string, unknown>, allowed: Set<string>, error: string): void {
	if (Object.keys(value).some((key) => !allowed.has(key))) throw new Error(error)
}
