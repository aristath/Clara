import { afterEach, beforeEach, describe, expect, it } from "vitest"
import type { AppHandle } from "$lib/server/core/app-db"
import { createAppDb } from "$lib/server/core/app-db"
import { createSessionsDb } from "$lib/server/core/user-db"
import {
	listAvailablePhoneDevices,
	queuePhoneAccessibilityWorkflow,
	queuePhoneCall,
	queuePhoneMessage,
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
