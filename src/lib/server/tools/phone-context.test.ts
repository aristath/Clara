import { afterEach, beforeEach, describe, expect, it } from "vitest"
import type { AppHandle } from "$lib/server/core/app-db"
import { createAppDb } from "$lib/server/core/app-db"
import { createSessionsDb } from "$lib/server/core/user-db"
import { configurePhoneContext, upsertPhoneContextObservations } from "$lib/server/phone-context/store"
import {
	currentPhoneLocation,
	latestPhoneDeviceContext,
	listPhoneContextHistory,
	listPhoneNamedPlaces,
	preparePhoneNavigation,
	removePhoneNamedPlace,
	savePhoneNamedPlace,
} from "./phone-context"

const PHONE_KEY = "phone-context-tools-public-key"
const LOCATION_ID = "11111111-1111-4111-8111-111111111111"

describe("phone context tools", () => {
	let app: AppHandle
	let userDb: ReturnType<typeof createSessionsDb>
	let phoneId: number

	beforeEach(() => {
		app = createAppDb(":memory:")
		userDb = createSessionsDb(":memory:")
		phoneId = app.registerDevice(PHONE_KEY, "Nothing Phone", "user-1")!
		configurePhoneContext(
			{
				locationMode: "background",
				precision: "precise",
				activityEnabled: true,
				deviceStateEnabled: true,
				bluetoothEnabled: false,
				approvedBluetoothDevices: [],
				retentionDays: 30,
				sampleIntervalMinutes: 30,
			},
			PHONE_KEY,
			900_000,
			userDb.db,
		)
	})

	afterEach(() => {
		app.db.close()
		userDb.db.close()
	})

	function observe(kind: "location" | "device_state", observedAt = 990_000): void {
		const observation =
			kind === "location"
				? {
						id: LOCATION_ID,
						schemaVersion: 1,
						kind,
						observedAt,
						source: "android",
						provenance: "fused_location",
						sensitivity: "precise_location",
						data: {
							latitude: 51.5,
							longitude: -0.12,
							accuracyMeters: 7,
							precision: "precise",
							provider: "fused",
							isMock: false,
							captureReason: "background_sample",
						},
					}
				: {
						id: "22222222-2222-4222-8222-222222222222",
						schemaVersion: 1,
						kind,
						observedAt,
						source: "android",
						provenance: "android_system",
						sensitivity: "device_context",
						data: {
							batteryPercent: 42,
							charging: false,
							powerSave: true,
							network: { type: "cellular", metered: true, validated: true },
							headset: "none",
							bluetooth: [],
						},
					}
		upsertPhoneContextObservations({ observations: [observation] }, PHONE_KEY, observedAt + 1_000, userDb.db)
	}

	it("returns a fresh retained location without waking the phone", () => {
		observe("location")
		expect(currentPhoneLocation({}, "user-1", app, userDb.db, 1_000_000)).toMatchObject({
			device_id: phoneId,
			device_label: "Nothing Phone",
			fresh: true,
			location: { id: LOCATION_ID, data: { latitude: 51.5, longitude: -0.12 } },
			command: null,
		})
	})

	it("queues a scoped preauthorized refresh when retained location is stale", () => {
		observe("location", 100_000)
		const result = currentPhoneLocation({ max_age_minutes: 5 }, "user-1", app, userDb.db, 1_000_000)
		expect(result).toMatchObject({
			device_id: phoneId,
			fresh: false,
			location: { id: LOCATION_ID },
			command: {
				kind: "location_current",
				status: "pending_execution",
				confirmation_policy: "preauthorized",
			},
		})
	})

	it("queries only live phones owned by the current user", () => {
		observe("location")
		observe("device_state", 995_000)
		expect(listPhoneContextHistory({ kind: "location", limit: 10 }, "user-1", app, userDb.db)).toEqual([
			expect.objectContaining({ id: LOCATION_ID, device_id: phoneId, device_label: "Nothing Phone" }),
		])
		expect(latestPhoneDeviceContext({}, "user-1", app, userDb.db)).toMatchObject({
			device_id: phoneId,
			context: { kind: "device_state", data: { batteryPercent: 42, powerSave: true } },
		})

		app.revokeDevice(phoneId)
		expect(() => listPhoneContextHistory({}, "user-1", app, userDb.db)).toThrow("phone_device_not_found")
	})

	it("manages named places without exposing the phone public key", () => {
		const saved = savePhoneNamedPlace(
			{ name: "Home", latitude: 51.5, longitude: -0.12, radius_meters: 125 },
			"user-1",
			app,
			userDb.db,
			1_000_000,
		)
		expect(saved).toMatchObject({ name: "Home", device_id: phoneId, enabled: true })
		expect(saved).not.toHaveProperty("device_pubkey")
		expect(listPhoneNamedPlaces({}, "user-1", app, userDb.db)).toEqual([
			expect.objectContaining({ id: saved.id, name: "Home", device_label: "Nothing Phone" }),
		])
		expect(removePhoneNamedPlace({ place_id: saved.id }, "user-1", app, userDb.db)).toEqual({
			removed: true,
			place_id: saved.id,
			device_id: phoneId,
			device_label: "Nothing Phone",
		})
	})

	it("prepares bounded navigation in the chosen phone with local confirmation", () => {
		expect(
			preparePhoneNavigation({ query: "Central station", mode: "navigate" }, "user-1", app, userDb.db, 1_000_000),
		).toMatchObject({
			device_id: phoneId,
			device_label: "Nothing Phone",
			kind: "navigation_prepare",
			status: "pending_confirmation",
			confirmation_policy: "always",
		})
	})
})
