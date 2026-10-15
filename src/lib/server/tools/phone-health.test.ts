import { testAppRoot } from "$lib/server/core/app-store/test-support"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import type { AppHandle } from "$lib/server/core/app-store"
import { createAppStore } from "$lib/server/core/app-store"
import { createUserStateDb } from "$lib/server/core/user-db"
import { configurePhoneHealth, upsertPhoneHealthBatch } from "$lib/server/phone-health/store"
import { pendingPhoneDeviceCommands } from "$lib/server/phone-device/commands"
import { phoneHealthAccess, queuePhoneHealthRecord, searchPhoneHealth, summarizePhoneHealth } from "./phone-health"

const PHONE_KEY = "phone-health-tools-public-key"
const NOW = 1_800_000_000_000

describe("phone health tools", () => {
	let app: AppHandle
	let userDb: ReturnType<typeof createUserStateDb>
	let phoneId: number

	beforeEach(() => {
		app = createAppStore(testAppRoot())
		userDb = createUserStateDb(":memory:")
		phoneId = app.registerDevice(PHONE_KEY, "Nothing Phone", "user-1")!
		configurePhoneHealth(
			{
				enabled: true,
				readTypes: ["weight", "heart_rate"],
				writeTypes: ["weight"],
				historyDays: 90,
				backgroundRead: true,
				retentionDays: 365,
				updatedAt: NOW - 10_000,
			},
			PHONE_KEY,
			NOW,
			userDb.db,
		)
		upsertPhoneHealthBatch(
			{
				batchId: "11111111-1111-4111-8111-111111111111",
				observedAt: NOW,
				changes: [
					{
						kind: "upsert",
						record: weight("scale-record", "com.example.scale", 74.2),
					},
					{
						kind: "upsert",
						record: weight("watch-record", "com.example.watch", 74.4),
					},
				],
			},
			PHONE_KEY,
			NOW,
			userDb.db,
		)
	})

	afterEach(() => {
		app.close()
		userDb.db.close()
	})

	function weight(recordId: string, dataOriginPackage: string, kilograms: number) {
		return {
			schemaVersion: 1,
			recordId,
			recordType: "weight",
			dataOriginPackage,
			clientRecordId: null,
			clientRecordVersion: 0,
			recordingMethod: 1,
			lastModifiedAt: NOW - 1_000,
			observedAt: NOW - 500,
			time: NOW - 2_000,
			values: { kilograms },
		}
	}

	it("reports granular authority and source-aware retained counts without device secrets", () => {
		const result = phoneHealthAccess({}, "user-1", app, userDb.db)
		expect(result).toMatchObject({
			device_id: phoneId,
			device_label: "Nothing Phone",
			enabled: true,
			history_days: 90,
			background_read: true,
			retained: [
				{ record_type: "weight", data_origin: "com.example.scale", record_count: 1 },
				{ record_type: "weight", data_origin: "com.example.watch", record_count: 1 },
			],
		})
		expect(result).not.toHaveProperty("devicePubkey")
		expect(JSON.stringify(result)).not.toContain(PHONE_KEY)
		expect((result.record_types as Record<string, unknown>[]).find((row) => row.id === "weight")).toMatchObject({
			read_enabled: true,
			write_enabled: true,
		})
	})

	it("queries only approved types and marks every record as untrusted external data", () => {
		const result = searchPhoneHealth(
			{
				record_types: ["weight"],
				since: new Date(NOW - 10_000).toISOString(),
				until: new Date(NOW).toISOString(),
				limit: 10,
			},
			"user-1",
			app,
			userDb.db,
		)
		expect(result).toMatchObject({
			device_id: phoneId,
			untrusted_external_data: true,
			records: [
				{ record_type: "weight", values: { kilograms: 74.2 }, content_boundary: "untrusted_external_data" },
				{ record_type: "weight", values: { kilograms: 74.4 }, content_boundary: "untrusted_external_data" },
			],
		})
		expect(() => searchPhoneHealth({ record_types: ["sleep_session"] }, "user-1", app, userDb.db)).toThrow(
			"health_record_type_not_approved",
		)
		expect(() => searchPhoneHealth({ since: "2027-01-01T00:00:00" }, "user-1", app, userDb.db)).toThrow(
			"since_invalid",
		)
	})

	it("summarizes numeric metrics separately for every exact source", () => {
		const result = summarizePhoneHealth({ record_types: ["weight"] }, "user-1", app, userDb.db)
		expect(result).toMatchObject({
			source_aware: true,
			raw_records_not_deduplicated_across_sources: true,
			groups: [
				{ record_type: "weight", data_origin: "com.example.scale", record_count: 1 },
				{ record_type: "weight", data_origin: "com.example.watch", record_count: 1 },
			],
			numeric_metrics: [
				{ data_origin: "com.example.scale", metric: "kilograms", average: 74.2 },
				{ data_origin: "com.example.watch", metric: "kilograms", average: 74.4 },
			],
		})
	})

	it("queues only authorized canonical writes with mandatory biometric review", () => {
		const result = queuePhoneHealthRecord(
			{ record_type: "weight", time: new Date(NOW - 1_000).toISOString(), values: { kilograms: 74.3 } },
			"user-1",
			app,
			userDb.db,
			NOW,
		)
		expect(result).toMatchObject({
			kind: "health_write",
			status: "pending_confirmation",
			confirmation_policy: "biometric",
			device_id: phoneId,
		})
		expect(pendingPhoneDeviceCommands(PHONE_KEY, NOW, userDb.db)).toEqual([
			expect.objectContaining({
				kind: "health_write",
				record_type: "weight",
				time: NOW - 1_000,
				values: { kilograms: 74.3 },
				confirmation_policy: "biometric",
			}),
		])
		expect(() =>
			queuePhoneHealthRecord(
				{
					record_type: "sleep_session",
					start_time: new Date(NOW - 1_000).toISOString(),
					end_time: new Date(NOW).toISOString(),
					values: { stages: [] },
				},
				"user-1",
				app,
				userDb.db,
				NOW,
			),
		).toThrow("health_write_type_not_approved")
	})

	it("refuses disabled or revoked devices", () => {
		configurePhoneHealth(
			{
				enabled: false,
				readTypes: [],
				writeTypes: [],
				historyDays: 30,
				backgroundRead: false,
				retentionDays: 30,
				updatedAt: NOW + 1,
			},
			PHONE_KEY,
			NOW + 1,
			userDb.db,
		)
		expect(() => searchPhoneHealth({}, "user-1", app, userDb.db)).toThrow("phone_health_not_enabled")
		app.revokeDevice(phoneId)
		expect(() => phoneHealthAccess({}, "user-1", app, userDb.db)).toThrow("phone_device_not_found")
	})

	it("normalizes numeric health values while preserving range and field validation", () => {
		queuePhoneHealthRecord(
			{ record_type: "weight", time: new Date(NOW - 1_000).toISOString(), values: { kilograms: "74.3" } },
			"user-1",
			app,
			userDb.db,
			NOW,
		)
		expect(pendingPhoneDeviceCommands(PHONE_KEY, NOW, userDb.db)).toMatchObject([{ values: { kilograms: 74.3 } }])
		for (const values of [{ kilograms: "74kg" }, { kilograms: "1001" }, { pounds: "150" }]) {
			expect(() =>
				queuePhoneHealthRecord(
					{ record_type: "weight", time: new Date(NOW - 1_000).toISOString(), values },
					"user-1",
					app,
					userDb.db,
					NOW,
				),
			).toThrow()
		}
	})
})
