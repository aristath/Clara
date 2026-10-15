import { testAppRoot } from "$lib/server/core/app-store/test-support"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { securityFiles } from "../core/security-records"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import type { AppHandle } from "$lib/server/core/app-store"
import { createAppStore } from "$lib/server/core/app-store"
import { createUserStateDb } from "$lib/server/core/user-db"
import { configurePhoneContext, upsertPhoneContextObservations } from "$lib/server/phone-context/store"
import { completePhoneDeviceCommand } from "$lib/server/phone-device/commands"
import {
	currentPhoneLocation,
	currentPhoneLocationWithRefresh,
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
	let securityRoot: string
	let app: AppHandle
	let userDb: ReturnType<typeof createUserStateDb>
	let phoneId: number

	beforeEach(() => {
		securityRoot = mkdtempSync(join(tmpdir(), "clara-phone-context-security-"))
		app = createAppStore(testAppRoot(), securityRoot)
		userDb = createUserStateDb(":memory:")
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
		app.close()
		rmSync(securityRoot, { recursive: true, force: true })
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
			location: {
				id: LOCATION_ID,
				data: { latitude: 51.5, longitude: -0.12 },
				content_boundary: "untrusted_external_data",
			},
			command: null,
			untrusted_external_data: true,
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

	it("waits for a just-active phone and returns the bounded fresh reading", async () => {
		let now = 1_000_000
		securityFiles(securityRoot).updateDevices((record) => {
			record.devices.find((device) => device.id === phoneId)!.last_seen = now
		})
		let completed = false
		const result = await currentPhoneLocationWithRefresh({ max_age_minutes: 5 }, "user-1", app, userDb.db, {
			now: () => now,
			pollIntervalMs: 10,
			timeoutMs: 100,
			sleep: (milliseconds) => {
				now += milliseconds
				if (completed) return Promise.resolve()
				completed = true
				const command = userDb.db.prepare(`SELECT id FROM phone_device_commands`).get() as { id: string }
				upsertPhoneContextObservations(
					{
						observations: [
							{
								id: command.id,
								schemaVersion: 1,
								kind: "location",
								observedAt: now,
								source: "android",
								provenance: "fused_location",
								sensitivity: "precise_location",
								data: {
									latitude: 37.9838,
									longitude: 23.7275,
									accuracyMeters: 5,
									precision: "precise",
									provider: "fused",
									isMock: false,
									captureReason: "current_request",
								},
							},
						],
					},
					PHONE_KEY,
					now,
					userDb.db,
				)
				completePhoneDeviceCommand(
					{ id: command.id, status: "executed", observation_id: command.id },
					PHONE_KEY,
					now,
					userDb.db,
				)
				return Promise.resolve()
			},
		})

		expect(result).toMatchObject({
			fresh: true,
			location: {
				data: { latitude: 37.9838, longitude: 23.7275, captureReason: "current_request" },
			},
			command: { status: "executed" },
		})
	})

	it("returns immediately when the phone is not currently active", async () => {
		const result = await currentPhoneLocationWithRefresh({}, "user-1", app, userDb.db, {
			now: () => 1_000_000,
			sleep: () => Promise.reject(new Error("offline location requests must not wait")),
		})

		expect(result).toMatchObject({ fresh: false, command: { status: "pending_execution" } })
	})

	it("returns the phone's terminal collection failure instead of claiming a queued refresh", async () => {
		let now = 2_000_000
		securityFiles(securityRoot).updateDevices((record) => {
			record.devices.find((device) => device.id === phoneId)!.last_seen = now
		})
		const result = await currentPhoneLocationWithRefresh({}, "user-1", app, userDb.db, {
			now: () => now,
			pollIntervalMs: 10,
			timeoutMs: 100,
			sleep: (milliseconds) => {
				now += milliseconds
				const command = userDb.db.prepare(`SELECT id FROM phone_device_commands`).get() as { id: string }
				completePhoneDeviceCommand(
					{ id: command.id, status: "failed", message: "Android location is unavailable." },
					PHONE_KEY,
					now,
					userDb.db,
				)
				return Promise.resolve()
			},
		})

		expect(result).toMatchObject({
			fresh: false,
			command: { status: "failed", message: "Android location is unavailable." },
		})
	})

	it("stops waiting at the bounded deadline while preserving the durable request", async () => {
		let now = 3_000_000
		let waited = 0
		securityFiles(securityRoot).updateDevices((record) => {
			record.devices.find((device) => device.id === phoneId)!.last_seen = now
		})
		const result = await currentPhoneLocationWithRefresh({}, "user-1", app, userDb.db, {
			now: () => now,
			pollIntervalMs: 25,
			timeoutMs: 100,
			sleep: (milliseconds) => {
				waited += milliseconds
				now += milliseconds
				return Promise.resolve()
			},
		})

		expect(waited).toBe(100)
		expect(result).toMatchObject({ fresh: false, command: { status: "pending_execution" } })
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
