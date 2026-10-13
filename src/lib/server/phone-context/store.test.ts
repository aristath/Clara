import { afterEach, beforeEach, describe, expect, it } from "vitest"
import type { Database as DatabaseType } from "better-sqlite3"
import { createUserStateDb } from "$lib/server/core/user-db"
import {
	configurePhoneContext,
	listPhoneContextObservations,
	listPhonePlaces,
	phoneContextObservation,
	phoneContextPreferences,
	prunePhoneContextHistory,
	purgePhoneContext,
	purgePhoneContextForDevice,
	removePhonePlace,
	upsertPhoneContextObservations,
	upsertPhonePlace,
} from "./store"

const PHONE_A = "phone-context-device-a"
const PHONE_B = "phone-context-device-b"
const LOCATION_ID = "11111111-1111-4111-8111-111111111111"
const ACTIVITY_ID = "22222222-2222-4222-8222-222222222222"
const STATE_ID = "33333333-3333-4333-8333-333333333333"
const PLACE_ID = "44444444-4444-4444-8444-444444444444"
let db: DatabaseType

function configure(device = PHONE_A, overrides: Record<string, unknown> = {}, now = 1_000) {
	return configurePhoneContext(
		{
			locationMode: "background",
			precision: "precise",
			activityEnabled: true,
			deviceStateEnabled: true,
			bluetoothEnabled: true,
			approvedBluetoothDevices: [{ id: "a".repeat(64), name: "Ear (2)" }],
			retentionDays: 30,
			sampleIntervalMinutes: 30,
			...overrides,
		},
		device,
		now,
		db,
	)
}

function location(overrides: Record<string, unknown> = {}) {
	return {
		id: LOCATION_ID,
		schemaVersion: 1,
		kind: "location",
		observedAt: 2_000,
		source: "android",
		provenance: "fused_location",
		sensitivity: "precise_location",
		data: {
			latitude: 37.9838,
			longitude: 23.7275,
			accuracyMeters: 8.5,
			precision: "precise",
			provider: "fused",
			isMock: false,
			captureReason: "current_request",
		},
		...overrides,
	}
}

function activity(overrides: Record<string, unknown> = {}) {
	return {
		id: ACTIVITY_ID,
		schemaVersion: 1,
		kind: "activity",
		observedAt: 2_100,
		source: "android",
		provenance: "activity_recognition",
		sensitivity: "device_context",
		data: { activity: "walking", transition: "enter" },
		...overrides,
	}
}

function deviceState(overrides: Record<string, unknown> = {}) {
	return {
		id: STATE_ID,
		schemaVersion: 1,
		kind: "device_state",
		observedAt: 2_200,
		source: "android",
		provenance: "android_system",
		sensitivity: "device_context",
		data: {
			batteryPercent: 74,
			charging: true,
			powerSave: false,
			network: { type: "wifi", metered: false, validated: true },
			headset: "bluetooth",
			bluetooth: [{ id: "a".repeat(64), name: "Ear (2)", connected: true }],
		},
		...overrides,
	}
}

describe("phone location and device context", () => {
	beforeEach(() => {
		db = createUserStateDb(":memory:").db
	})

	afterEach(() => db.close())

	it("stores bounded consent and retention preferences per authenticated device", () => {
		expect(configure()).toMatchObject({
			locationMode: "background",
			precision: "precise",
			activityEnabled: true,
			deviceStateEnabled: true,
			bluetoothEnabled: true,
			approvedBluetoothDevices: [{ id: "a".repeat(64), name: "Ear (2)" }],
			retentionDays: 30,
			sampleIntervalMinutes: 30,
		})
		expect(phoneContextPreferences(PHONE_A, db)).toMatchObject({ locationMode: "background", retentionDays: 30 })
		expect(phoneContextPreferences(PHONE_B, db)).toMatchObject({
			locationMode: "off",
			activityEnabled: false,
			deviceStateEnabled: false,
			bluetoothEnabled: false,
			approvedBluetoothDevices: [],
			retentionDays: 30,
			sampleIntervalMinutes: 30,
		})
		expect(() => configure(PHONE_A, { retentionDays: 0 })).toThrow("phone_context_retention_invalid")
		expect(() => configure(PHONE_A, { sampleIntervalMinutes: 5 })).toThrow("phone_context_sample_interval_invalid")
		expect(() => configure(PHONE_A, { locationMode: "always" })).toThrow("phone_context_location_mode_invalid")
	})

	it("deduplicates stable observation IDs and preserves typed provenance", () => {
		configure()
		expect(
			upsertPhoneContextObservations(
				{ observations: [location(), activity(), deviceState()] },
				PHONE_A,
				3_000,
				db,
			),
		).toEqual({ accepted: 3, duplicates: 0, pruned: 0 })
		expect(upsertPhoneContextObservations({ observations: [location()] }, PHONE_A, 3_100, db)).toEqual({
			accepted: 0,
			duplicates: 1,
			pruned: 0,
		})
		expect(listPhoneContextObservations({ limit: 10 }, PHONE_A, db)).toMatchObject([
			{ id: STATE_ID, kind: "device_state", observedAt: 2_200, provenance: "android_system" },
			{ id: ACTIVITY_ID, kind: "activity", observedAt: 2_100, provenance: "activity_recognition" },
			{ id: LOCATION_ID, kind: "location", observedAt: 2_000, sensitivity: "precise_location" },
		])
		expect(phoneContextObservation(LOCATION_ID, PHONE_A, db)).toMatchObject({
			id: LOCATION_ID,
			kind: "location",
			data: { latitude: 37.9838, longitude: 23.7275 },
		})
		expect(phoneContextObservation(LOCATION_ID, PHONE_B, db)).toBeNull()
		expect(() =>
			upsertPhoneContextObservations(
				{ observations: [location({ data: { ...(location().data as object), latitude: 1 } })] },
				PHONE_A,
				3_200,
				db,
			),
		).toThrow("phone_context_observation_conflict")
	})

	it("stores provider confidence only for sampled activity readings", () => {
		configure()
		const sampled = activity({
			id: "55555555-5555-4555-8555-555555555555",
			data: { activity: "walking", confidence: 91, transition: "sample" },
		})
		expect(upsertPhoneContextObservations({ observations: [sampled] }, PHONE_A, 3_000, db)).toMatchObject({
			accepted: 1,
		})
		expect(listPhoneContextObservations({ kind: "activity", limit: 10 }, PHONE_A, db)[0]).toMatchObject({
			data: { activity: "walking", confidence: 91, transition: "sample" },
		})
		expect(() =>
			upsertPhoneContextObservations(
				{ observations: [activity({ data: { activity: "walking", confidence: 100, transition: "enter" } })] },
				PHONE_A,
				3_000,
				db,
			),
		).toThrow("phone_context_activity_confidence_invalid")
		expect(() =>
			upsertPhoneContextObservations(
				{ observations: [activity({ data: { activity: "walking", transition: "sample" } })] },
				PHONE_A,
				3_000,
				db,
			),
		).toThrow("phone_context_activity_confidence_invalid")
	})

	it("rejects observations outside consent and rejects malformed or overbroad payloads", () => {
		configure(PHONE_A, {
			locationMode: "on_demand",
			precision: "approximate",
			activityEnabled: false,
			deviceStateEnabled: true,
			bluetoothEnabled: false,
			approvedBluetoothDevices: [],
		})
		expect(() => upsertPhoneContextObservations({ observations: [location()] }, PHONE_A, 3_000, db)).toThrow(
			"phone_context_precision_not_approved",
		)
		expect(() => upsertPhoneContextObservations({ observations: [activity()] }, PHONE_A, 3_000, db)).toThrow(
			"phone_context_activity_not_approved",
		)
		expect(() => upsertPhoneContextObservations({ observations: [deviceState()] }, PHONE_A, 3_000, db)).toThrow(
			"phone_context_bluetooth_not_approved",
		)
		expect(() =>
			upsertPhoneContextObservations(
				{
					observations: [
						location({
							sensitivity: "approximate_location",
							data: { ...(location().data as object), latitude: 91, precision: "approximate" },
						}),
					],
				},
				PHONE_A,
				3_000,
				db,
			),
		).toThrow("phone_context_latitude_invalid")
		expect(() =>
			upsertPhoneContextObservations(
				{ observations: Array.from({ length: 101 }, (_, index) => location({ id: `${index}` })) },
				PHONE_A,
				3_000,
				db,
			),
		).toThrow("phone_context_observation_batch_invalid")
		configure()
		expect(() =>
			upsertPhoneContextObservations(
				{
					observations: [
						deviceState({
							id: "66666666-6666-4666-8666-666666666666",
							data: {
								...(deviceState().data as object),
								bluetooth: [{ id: "b".repeat(64), name: "Unapproved", connected: true }],
							},
						}),
					],
				},
				PHONE_A,
				3_000,
				db,
			),
		).toThrow("phone_context_bluetooth_device_not_approved")
	})

	it("stores named places per phone and removes them without crossing device boundaries", () => {
		configure()
		configure(PHONE_B)
		const place = {
			id: PLACE_ID,
			name: "Home",
			latitude: 37.98,
			longitude: 23.72,
			radiusMeters: 125,
			enabled: true,
		}
		expect(upsertPhonePlace(place, PHONE_A, 2_000, db)).toMatchObject({ id: PLACE_ID, name: "Home" })
		expect(upsertPhonePlace({ ...place, name: "Home base", radiusMeters: 150 }, PHONE_A, 3_000, db)).toMatchObject({
			name: "Home base",
			radiusMeters: 150,
		})
		expect(upsertPhonePlace({ ...place, name: "Other phone" }, PHONE_B, 2_500, db)).toMatchObject({
			name: "Other phone",
		})
		expect(listPhonePlaces(PHONE_A, db)).toHaveLength(1)
		expect(removePhonePlace({ id: PLACE_ID }, PHONE_A, db)).toBe(true)
		expect(listPhonePlaces(PHONE_A, db)).toEqual([])
		expect(listPhonePlaces(PHONE_B, db)).toHaveLength(1)
		expect(() => upsertPhonePlace({ ...place, radiusMeters: 10 }, PHONE_A, 3_000, db)).toThrow(
			"phone_place_radius_invalid",
		)
	})

	it("prunes by each device retention and keeps disabling separate from deletion", () => {
		configure(PHONE_A, { retentionDays: 1 }, 1_000)
		configure(PHONE_B, { retentionDays: 30 }, 1_000)
		upsertPhoneContextObservations({ observations: [location({ observedAt: 1_000 })] }, PHONE_A, 2_000, db)
		upsertPhoneContextObservations({ observations: [location({ observedAt: 1_000 })] }, PHONE_B, 2_000, db)
		configure(
			PHONE_A,
			{
				locationMode: "off",
				activityEnabled: false,
				deviceStateEnabled: false,
				bluetoothEnabled: false,
				approvedBluetoothDevices: [],
				retentionDays: 1,
			},
			3_000,
		)
		expect(listPhoneContextObservations({ limit: 10 }, PHONE_A, db)).toHaveLength(1)
		expect(prunePhoneContextHistory(86_402_000, db)).toBe(1)
		expect(listPhoneContextObservations({ limit: 10 }, PHONE_A, db)).toEqual([])
		expect(listPhoneContextObservations({ limit: 10 }, PHONE_B, db)).toHaveLength(1)
	})

	it("deletes selected categories or every trace for a revoked device", () => {
		configure()
		upsertPhonePlace(
			{ id: PLACE_ID, name: "Home", latitude: 37.98, longitude: 23.72, radiusMeters: 100, enabled: true },
			PHONE_A,
			2_000,
			db,
		)
		upsertPhoneContextObservations({ observations: [location(), activity(), deviceState()] }, PHONE_A, 3_000, db)
		expect(purgePhoneContext({ scope: "location" }, PHONE_A, db)).toEqual({ observations: 1, places: 0 })
		expect(listPhonePlaces(PHONE_A, db)).toHaveLength(1)
		expect(purgePhoneContext({ scope: "places" }, PHONE_A, db)).toEqual({ observations: 0, places: 1 })
		expect(purgePhoneContextForDevice(PHONE_A, db)).toEqual({ observations: 2, places: 0, preferences: 1 })
		expect(phoneContextPreferences(PHONE_A, db).locationMode).toBe("off")
	})
})
