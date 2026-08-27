import { afterEach, beforeEach, describe, expect, it } from "vitest"
import type { AppHandle } from "$lib/server/core/app-db"
import { createAppDb } from "$lib/server/core/app-db"
import { createSessionsDb } from "$lib/server/core/user-db"
import {
	listAvailablePhoneDevices,
	queuePhoneAlarm,
	queuePhoneAccessibilityWorkflow,
	queuePhoneCall,
	queuePhoneMessage,
	queuePhoneTimer,
} from "./phone-device"

describe("phone device tools", () => {
	let app: AppHandle
	let userDb: ReturnType<typeof createSessionsDb>

	beforeEach(() => {
		app = createAppDb(":memory:")
		userDb = createSessionsDb(":memory:")
	})

	afterEach(() => {
		app.db.close()
		userDb.db.close()
	})

	it("targets the only paired phone without exposing its public key", () => {
		const id = app.registerDevice("phone-a-public-key", "Nothing Phone", "user-1")!
		expect(listAvailablePhoneDevices("user-1", app)).toEqual([
			expect.objectContaining({ id, label: "Nothing Phone", paired: true }),
		])
		expect(listAvailablePhoneDevices("user-1", app)[0]).not.toHaveProperty("pubkey")

		const command = queuePhoneMessage({ recipient: "+306900000000", body: "On my way" }, "user-1", app, userDb.db)
		expect(command).toMatchObject({
			device_id: id,
			device_label: "Nothing Phone",
			kind: "message_compose",
			requested_by: "user:user-1:assistant",
			confirmation_policy: "always",
		})
	})

	it("requires an explicit device when more than one live phone is paired", () => {
		const first = app.registerDevice("phone-a-public-key", "Phone A", "user-1")!
		const second = app.registerDevice("phone-b-public-key", "Phone B", "user-1")!
		expect(() => queuePhoneCall({ phone_number: "+306900000000" }, "user-1", app, userDb.db)).toThrow(
			"phone_device_required",
		)
		const command = queuePhoneCall({ device_id: second, phone_number: "+306900000000" }, "user-1", app, userDb.db)
		expect(command).toMatchObject({ device_id: second, device_label: "Phone B", kind: "call_prepare" })
		expect(command.device_id).not.toBe(first)
	})

	it("never targets another user or a revoked device", () => {
		const other = app.registerDevice("phone-other-public-key", "Other phone", "other")!
		const revoked = app.registerDevice("phone-revoked-public-key", "Lost phone", "user-1")!
		app.revokeDevice(revoked)

		expect(listAvailablePhoneDevices("user-1", app)).toEqual([])
		expect(() => queuePhoneMessage({ device_id: other, body: "Private" }, "user-1", app, userDb.db)).toThrow(
			"phone_device_not_found",
		)
		expect(() => queuePhoneMessage({ device_id: revoked, body: "Private" }, "user-1", app, userDb.db)).toThrow(
			"phone_device_not_found",
		)
	})

	it("queues locally confirmed clock actions with canonical bounded values", () => {
		const id = app.registerDevice("phone-a-public-key", "Nothing Phone", "user-1")!
		const alarm = queuePhoneAlarm(
			{ hour: 7, minute: 5, message: "Morning medication", repeat_days: ["monday", "wednesday", "friday"] },
			"user-1",
			app,
			userDb.db,
		)
		const timer = queuePhoneTimer({ seconds: 600, message: "Pasta" }, "user-1", app, userDb.db)

		expect(alarm).toMatchObject({
			device_id: id,
			kind: "alarm_set",
			status: "pending_confirmation",
			confirmation_policy: "always",
		})
		expect(timer).toMatchObject({ device_id: id, kind: "timer_start", confirmation_policy: "always" })
		const rows = userDb.db
			.prepare(`SELECT kind, payload_json FROM phone_device_commands ORDER BY created_at, rowid`)
			.all() as { kind: string; payload_json: string }[]
		const decoded = rows.map((row) => ({ kind: row.kind, payload: JSON.parse(row.payload_json) as unknown }))
		expect(decoded).toEqual([
			{ kind: "alarm_set", payload: { hour: 7, minutes: 5, message: "Morning medication", days: [2, 4, 6] } },
			{ kind: "timer_start", payload: { seconds: 600, message: "Pasta" } },
		])
	})

	it("rejects ambiguous or unsafe clock requests before queueing", () => {
		app.registerDevice("phone-a-public-key", "Nothing Phone", "user-1")!
		expect(() => queuePhoneAlarm({ hour: 24, minute: 0 }, "user-1", app, userDb.db)).toThrow("alarm_hour_invalid")
		expect(() => queuePhoneAlarm({ hour: 7, minute: 60 }, "user-1", app, userDb.db)).toThrow("alarm_minutes_invalid")
		expect(() =>
			queuePhoneAlarm({ hour: 7, minute: 0, repeat_days: ["monday", "monday"] }, "user-1", app, userDb.db),
		).toThrow("alarm_days_duplicate")
		expect(() => queuePhoneAlarm({ hour: 7, minute: 0, repeat_days: ["someday"] }, "user-1", app, userDb.db)).toThrow(
			"alarm_day_invalid",
		)
		expect(() => queuePhoneTimer({ seconds: 0 }, "user-1", app, userDb.db)).toThrow("timer_seconds_invalid")
		expect(() => queuePhoneTimer({ seconds: 86_401 }, "user-1", app, userDb.db)).toThrow("timer_seconds_invalid")
		expect(userDb.db.prepare(`SELECT COUNT(*) FROM phone_device_commands`).pluck().get()).toBe(0)
	})

	it("queues a locally reviewed accessibility workflow without exposing the device key", () => {
		const id = app.registerDevice("phone-a-public-key", "Nothing Phone", "user-1")!
		const command = queuePhoneAccessibilityWorkflow(
			{
				user_request: "Open notes and publish the reviewed draft",
				allowed_packages: ["com.example.notes"],
				risk: "ordinary",
				steps: [
					{ id: "open", action: "launch", package_name: "com.example.notes" },
					{
						id: "publish",
						action: "click",
						package_name: "com.example.notes",
						selector: { text: "Publish" },
						risk: "sensitive",
					},
				],
			},
			"user-1",
			app,
			userDb.db,
		)

		expect(command).toMatchObject({
			device_id: id,
			device_label: "Nothing Phone",
			kind: "accessibility_workflow",
			status: "pending_confirmation",
			confirmation_policy: "biometric",
		})
		expect(command).not.toHaveProperty("device_pubkey")
	})
})
