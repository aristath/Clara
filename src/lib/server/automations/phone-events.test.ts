import { testAutomationStore } from "$lib/server/automations/test-support"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import type { Database as DatabaseType } from "better-sqlite3"
import { createUserStateDb } from "$lib/server/core/user-db"
import {
	pendingAutomationEvents,
	purgeAutomationEventObservations,
	purgeAutomationHealthObservations,
	purgePhoneAutomationObservationsForDevice,
} from "./event-outbox"
import { enqueuePhoneAutomationEventBatch } from "./phone-events"

const DEVICE_A = "phone-automation-device-a"
const DEVICE_B = "phone-automation-device-b"
const EVENT_ID = "70000000-0000-4000-8000-000000000001"
const RULE_ID = "70000000-0000-4000-8000-000000000002"

let db: DatabaseType

function batch(overrides: Record<string, unknown> = {}): Record<string, unknown> {
	return {
		schema_version: 1,
		events: [
			{
				id: EVENT_ID,
				kind: "location",
				occurred_at: 10_000,
				observed_at: 10_001,
				payload: { transition: "enter", placeId: "home" },
				lineage_rule_ids: [RULE_ID],
				retention_days: 30,
			},
		],
		...overrides,
	}
}

describe("authenticated phone automation events", () => {
	beforeEach(() => {
		db = createUserStateDb(":memory:").db
	})

	afterEach(() => db.close())

	it("injects device identity and policy, deduplicates retries, and namespaces devices", () => {
		expect(enqueuePhoneAutomationEventBatch(batch(), DEVICE_A, 20_000, testAutomationStore(db))).toEqual({
			accepted: 1,
			duplicates: 0,
		})
		expect(enqueuePhoneAutomationEventBatch(batch(), DEVICE_A, 20_001, testAutomationStore(db))).toEqual({
			accepted: 0,
			duplicates: 1,
		})
		expect(enqueuePhoneAutomationEventBatch(batch(), DEVICE_B, 20_002, testAutomationStore(db))).toEqual({
			accepted: 1,
			duplicates: 0,
		})

		const events = pendingAutomationEvents(testAutomationStore(db), 30_000).map((entry) => entry.event)
		expect(events).toHaveLength(2)
		expect(new Set(events.map((event) => event.id)).size).toBe(2)
		expect(events.find((event) => event.devicePubkey === DEVICE_A)).toMatchObject({
			kind: "location",
			occurredAt: 10_000,
			lineageRuleIds: [RULE_ID],
			observation: {
				schemaVersion: 1,
				source: "android.geofence",
				sourceEventId: EVENT_ID,
				observedAt: 10_001,
				sensitivity: "sensitive",
				retentionDays: 30,
				deletionPolicy: "category_purge",
				deletionCategory: "location",
			},
		})
	})

	it("rejects authority fields and non-phone event kinds", () => {
		const raw = (batch().events as Record<string, unknown>[])[0]
		expect(() =>
			enqueuePhoneAutomationEventBatch(
				batch({ events: [{ ...raw, targetRuleId: RULE_ID }] }),
				DEVICE_A,
				20_000,
				testAutomationStore(db),
			),
		).toThrow("automation_phone_event_field_invalid")
		expect(() =>
			enqueuePhoneAutomationEventBatch(
				batch({ events: [{ ...raw, kind: "clara" }] }),
				DEVICE_A,
				20_000,
				testAutomationStore(db),
			),
		).toThrow("automation_phone_event_kind_invalid")
	})

	it("rolls back the entire batch on conflict or malformed observations", () => {
		const first = (batch().events as Record<string, unknown>[])[0]
		expect(() =>
			enqueuePhoneAutomationEventBatch(
				batch({
					events: [
						{ ...first, id: "70000000-0000-4000-8000-000000000003" },
						{ ...first, id: "not-a-uuid" },
					],
				}),
				DEVICE_A,
				20_000,
				testAutomationStore(db),
			),
		).toThrow("automation_phone_event_id_invalid")
		expect(pendingAutomationEvents(testAutomationStore(db), 30_000)).toEqual([])

		enqueuePhoneAutomationEventBatch(batch(), DEVICE_A, 20_001, testAutomationStore(db))
		expect(() =>
			enqueuePhoneAutomationEventBatch(
				batch({ events: [{ ...first, payload: { transition: "exit", placeId: "home" } }] }),
				DEVICE_A,
				20_002,
				testAutomationStore(db),
			),
		).toThrow("automation_event_id_conflict")
		expect(pendingAutomationEvents(testAutomationStore(db), 30_000)).toHaveLength(1)
	})

	it("purges only the authenticated device and observation category", () => {
		const raw = (batch().events as Record<string, unknown>[])[0]
		enqueuePhoneAutomationEventBatch(
			batch({
				events: [
					raw,
					{
						...raw,
						id: "70000000-0000-4000-8000-000000000003",
						kind: "health",
						payload: { event: "created", recordType: "steps" },
					},
				],
			}),
			DEVICE_A,
			20_000,
			testAutomationStore(db),
		)
		enqueuePhoneAutomationEventBatch(batch(), DEVICE_B, 20_001, testAutomationStore(db))

		expect(purgeAutomationEventObservations(testAutomationStore(db), DEVICE_A, new Set(["location"]))).toBe(1)
		expect(
			pendingAutomationEvents(testAutomationStore(db), 30_000).map((entry) => [
				entry.event.devicePubkey,
				entry.event.kind,
			]),
		).toEqual([
			[DEVICE_A, "health"],
			[DEVICE_B, "location"],
		])
		expect(purgeAutomationHealthObservations(testAutomationStore(db), DEVICE_A, new Set(["steps"]))).toBe(1)
		expect(
			pendingAutomationEvents(testAutomationStore(db), 30_000).map((entry) => entry.event.devicePubkey),
		).toEqual([DEVICE_B])
		expect(purgePhoneAutomationObservationsForDevice(testAutomationStore(db), DEVICE_B)).toBe(1)
		expect(pendingAutomationEvents(testAutomationStore(db), 30_000)).toEqual([])
	})
})
