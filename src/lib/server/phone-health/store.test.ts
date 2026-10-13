import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { createUserStateDb } from "$lib/server/core/user-db"
import type { Database as DatabaseType } from "better-sqlite3"
import {
	configurePhoneHealth,
	listPhoneHealthRecords,
	phoneHealthRecordStats,
	phoneHealthNumericStats,
	phoneHealthPreferences,
	purgePhoneHealthForDevice,
	upsertPhoneHealthBatch,
} from "./store"

const DEVICE = "health-device-public-key-0001"
const NOW = 1_800_000_000_000
let db: DatabaseType

function instantRecord(overrides: Record<string, unknown> = {}) {
	return {
		schemaVersion: 1,
		recordId: "record-weight-1",
		recordType: "weight",
		dataOriginPackage: "com.example.scale",
		clientRecordId: null,
		clientRecordVersion: 0,
		recordingMethod: 1,
		lastModifiedAt: NOW - 1_000,
		observedAt: NOW - 500,
		time: NOW - 2_000,
		zoneOffsetSeconds: 7_200,
		device: { manufacturer: "Example", model: "Scale" },
		values: { kilograms: 74.2 },
		...overrides,
	}
}

beforeEach(() => {
	db = createUserStateDb(":memory:").db
})

afterEach(() => db.close())

describe("phone health store", () => {
	it("persists granular scopes and removes data when a read scope is withdrawn", () => {
		const configured = configurePhoneHealth(
			{
				enabled: true,
				readTypes: ["weight", "heart_rate"],
				writeTypes: ["weight"],
				historyDays: 90,
				backgroundRead: true,
				retentionDays: 365,
				updatedAt: NOW - 10_000,
			},
			DEVICE,
			NOW,
			db,
		)
		expect(configured).toMatchObject({
			enabled: true,
			readTypes: ["heart_rate", "weight"],
			writeTypes: ["weight"],
			historyDays: 90,
			backgroundRead: true,
		})

		upsertPhoneHealthBatch(
			{
				batchId: "762d6121-198b-4c84-aa32-1ee0f533a8c8",
				observedAt: NOW - 100,
				changes: [{ kind: "upsert", record: instantRecord() }],
			},
			DEVICE,
			NOW,
			db,
		)
		expect(listPhoneHealthRecords({}, DEVICE, db)).toHaveLength(1)

		const reduced = configurePhoneHealth(
			{
				enabled: true,
				readTypes: ["heart_rate"],
				writeTypes: [],
				historyDays: 90,
				backgroundRead: true,
				retentionDays: 365,
				updatedAt: NOW,
			},
			DEVICE,
			NOW,
			db,
		)
		expect(reduced.pruned).toBe(1)
		expect(reduced.writeTypes).toEqual([])
		expect(listPhoneHealthRecords({}, DEVICE, db)).toEqual([])
	})

	it("deduplicates batches and preserves source attribution and newest revisions", () => {
		configurePhoneHealth(
			{
				enabled: true,
				readTypes: ["weight"],
				writeTypes: [],
				historyDays: 30,
				backgroundRead: false,
				retentionDays: 365,
				updatedAt: NOW - 10_000,
			},
			DEVICE,
			NOW,
			db,
		)
		const payload = {
			batchId: "5d816307-d3a5-42c2-84d9-eac2c39bbc85",
			observedAt: NOW - 100,
			changes: [{ kind: "upsert", record: instantRecord() }],
		}
		expect(upsertPhoneHealthBatch(payload, DEVICE, NOW, db)).toMatchObject({ upserted: 1, deleted: 0 })
		expect(upsertPhoneHealthBatch(payload, DEVICE, NOW + 1, db)).toMatchObject({ upserted: 1, deleted: 0 })
		const [record] = listPhoneHealthRecords({}, DEVICE, db)
		expect(record.data_origin).toBe("com.example.scale")
		expect(JSON.parse(record.payload_json)).toMatchObject({ values: { kilograms: 74.2 } })
		expect(phoneHealthPreferences(DEVICE, db).lastSyncAt).toBe(NOW - 100)
		expect(phoneHealthRecordStats({}, DEVICE, db)).toEqual([
			{
				record_type: "weight",
				data_origin: "com.example.scale",
				record_count: 1,
				first_time: NOW - 2_000,
				last_time: NOW - 2_000,
			},
		])
		expect(phoneHealthNumericStats({}, DEVICE, db)).toEqual([
			{
				record_type: "weight",
				data_origin: "com.example.scale",
				metric: "kilograms",
				sample_count: 1,
				minimum: 74.2,
				maximum: 74.2,
				average: 74.2,
			},
		])

		expect(() =>
			upsertPhoneHealthBatch(
				{ ...payload, changes: [{ kind: "delete", recordId: "record-weight-1", recordType: "weight" }] },
				DEVICE,
				NOW,
				db,
			),
		).toThrow("health_batch_replay_mismatch")
	})

	it("rejects unapproved, out-of-window, malformed, and oversized health data", () => {
		configurePhoneHealth(
			{
				enabled: true,
				readTypes: ["weight"],
				writeTypes: [],
				historyDays: 7,
				backgroundRead: false,
				retentionDays: 30,
				updatedAt: NOW - 1_000,
			},
			DEVICE,
			NOW,
			db,
		)
		const batch = (record: Record<string, unknown>, id: string) => ({
			batchId: id,
			observedAt: NOW,
			changes: [{ kind: "upsert", record }],
		})
		expect(() =>
			upsertPhoneHealthBatch(
				batch(
					instantRecord({
						recordType: "sleep_session",
						time: undefined,
						zoneOffsetSeconds: undefined,
						startTime: NOW - 2_000,
						endTime: NOW - 1_000,
					}),
					"96876f13-5db6-41e8-9679-024d148c779b",
				),
				DEVICE,
				NOW,
				db,
			),
		).toThrow("health_record_type_not_approved")
		expect(() =>
			upsertPhoneHealthBatch(
				batch(instantRecord({ time: NOW - 8 * 86_400_000 }), "0ead334b-7602-4984-972c-03dc734ff9e7"),
				DEVICE,
				NOW,
				db,
			),
		).toThrow("health_record_outside_approved_history")
		expect(() =>
			upsertPhoneHealthBatch(
				batch(instantRecord({ values: { bad_key: 1 } }), "9a0e909b-e6e3-42d0-86ba-42b70686ce63"),
				DEVICE,
				NOW,
				db,
			),
		).toThrow("health_values_key_invalid")
		expect(() =>
			upsertPhoneHealthBatch(
				batch(instantRecord({ values: { kilograms: "heavy" } }), "de95dd43-f88d-40c4-a181-90187bbc430e"),
				DEVICE,
				NOW,
				db,
			),
		).toThrow("health_write_kilograms_invalid")
		expect(() =>
			upsertPhoneHealthBatch(
				batch(
					instantRecord({ values: { samples: Array.from({ length: 20_001 }, () => 1) } }),
					"9f1e9e24-e52e-4f21-9529-bf603d694ac2",
				),
				DEVICE,
				NOW,
				db,
			),
		).toThrow("health_values_array_too_large")
		expect(() =>
			configurePhoneHealth(
				{
					enabled: false,
					readTypes: [],
					writeTypes: [],
					historyDays: 30,
					backgroundRead: false,
					retentionDays: 30,
					updatedAt: NOW - 1_000,
				},
				DEVICE,
				NOW,
				db,
			),
		).toThrow("health_configuration_revision_conflict")
	})

	it("applies deletion changes and purges every retained row on device revocation", () => {
		configurePhoneHealth(
			{
				enabled: true,
				readTypes: ["weight"],
				writeTypes: [],
				historyDays: 30,
				backgroundRead: false,
				retentionDays: 365,
				updatedAt: NOW - 1_000,
			},
			DEVICE,
			NOW,
			db,
		)
		upsertPhoneHealthBatch(
			{
				batchId: "b9b73e33-623f-4594-aa9f-146999ff9d5c",
				observedAt: NOW,
				changes: [{ kind: "upsert", record: instantRecord() }],
			},
			DEVICE,
			NOW,
			db,
		)
		expect(
			upsertPhoneHealthBatch(
				{
					batchId: "5d930573-2141-43dd-9b7d-05aeb498cc1e",
					observedAt: NOW,
					changes: [{ kind: "delete", recordId: "record-weight-1", recordType: "weight" }],
				},
				DEVICE,
				NOW,
				db,
			).deleted,
		).toBe(1)
		expect(listPhoneHealthRecords({}, DEVICE, db)).toEqual([])
		expect(purgePhoneHealthForDevice(DEVICE, db)).toMatchObject({ batches: 2, preferences: 1 })
	})
})
