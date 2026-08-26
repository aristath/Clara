import { afterEach, beforeEach, describe, expect, it } from "vitest"
import type { Database as DatabaseType } from "better-sqlite3"
import { createSessionsDb } from "$lib/server/core/user-db"
import {
	completePhoneDeviceCommand,
	pendingPhoneDeviceCommands,
	phoneDeviceCommandStatus,
	queuePhoneDeviceCommand,
} from "./commands"

const DEVICE_A = "device-a-public-key"
const DEVICE_B = "device-b-public-key"

describe("phone device command queue", () => {
	let db: DatabaseType

	beforeEach(() => {
		db = createSessionsDb(":memory:").db
	})

	afterEach(() => db.close())

	it("queues message composition and call preparation for one authenticated device", () => {
		const message = queuePhoneDeviceCommand(
			DEVICE_A,
			{ kind: "message_compose", recipient: "+30 690 000 0000", body: "Dinner at eight?" },
			2_000,
			db,
			"user:user-1:assistant",
		)
		const call = queuePhoneDeviceCommand(
			DEVICE_A,
			{ kind: "call_prepare", phoneNumber: "+30 690 000 0000" },
			2_001,
			db,
		)

		expect(message.status).toBe("pending_confirmation")
		expect(message).toMatchObject({
			requested_by: "user:user-1:assistant",
			confirmation_policy: "always",
			completed_by: null,
		})
		expect(call.status).toBe("pending_confirmation")
		expect(pendingPhoneDeviceCommands(DEVICE_A, 2_002, db)).toEqual([
			expect.objectContaining({
				id: message.id,
				kind: "message_compose",
				recipient: "+30 690 000 0000",
				body: "Dinner at eight?",
				requested_by: "user:user-1:assistant",
				confirmation_policy: "always",
			}),
			expect.objectContaining({
				id: call.id,
				kind: "call_prepare",
				phone_number: "+30 690 000 0000",
			}),
		])
		expect(pendingPhoneDeviceCommands(DEVICE_B, 2_002, db)).toEqual([])
	})

	it("validates bounded intent data without accepting arbitrary URIs", () => {
		expect(() =>
			queuePhoneDeviceCommand(DEVICE_A, { kind: "message_compose", recipient: "https://evil.test" }, 2_000, db),
		).toThrow("message_recipient_invalid")
		expect(() =>
			queuePhoneDeviceCommand(DEVICE_A, { kind: "call_prepare", phoneNumber: "tel:+306900000000" }, 2_000, db),
		).toThrow("phone_number_invalid")
		expect(() =>
			queuePhoneDeviceCommand(
				DEVICE_A,
				{ kind: "call_prepare", phoneNumber: "+306900000000\nACTION_CALL" },
				2_000,
				db,
			),
		).toThrow("phone_number_invalid")
		expect(() =>
			queuePhoneDeviceCommand(DEVICE_A, { kind: "message_compose", body: "x".repeat(4_001) }, 2_000, db),
		).toThrow("message_body_too_large")
		expect(() => queuePhoneDeviceCommand(DEVICE_A, { kind: "message_compose" }, 2_000, db)).toThrow(
			"message_content_required",
		)
	})

	it("deduplicates an identical pending handoff but keeps distinct requests", () => {
		const first = queuePhoneDeviceCommand(
			DEVICE_A,
			{ kind: "message_compose", recipient: "+306900000000", body: "One" },
			2_000,
			db,
		)
		const replay = queuePhoneDeviceCommand(
			DEVICE_A,
			{ kind: "message_compose", recipient: "+306900000000", body: "One" },
			2_100,
			db,
		)
		const different = queuePhoneDeviceCommand(
			DEVICE_A,
			{ kind: "message_compose", recipient: "+306900000000", body: "Two" },
			2_200,
			db,
		)

		expect(replay.id).toBe(first.id)
		expect(different.id).not.toBe(first.id)
	})

	it("accepts a terminal result only from the targeted authenticated device", () => {
		const command = queuePhoneDeviceCommand(
			DEVICE_A,
			{ kind: "call_prepare", phoneNumber: "+306900000000" },
			2_000,
			db,
		)
		expect(completePhoneDeviceCommand({ id: command.id, status: "executed" }, DEVICE_B, 2_100, db)).toBe(false)
		expect(
			completePhoneDeviceCommand(
				{ id: command.id, status: "executed", message: "Dialer opened" },
				DEVICE_A,
				2_200,
				db,
			),
		).toBe(true)
		expect(phoneDeviceCommandStatus(command.id, db)).toMatchObject({
			id: command.id,
			status: "executed",
			message: "Dialer opened",
			completed_at: 2_200,
			completed_by: "android_device",
			confirmation_policy: "always",
		})
	})

	it("expires stale requests and never revives them with a late result", () => {
		const command = queuePhoneDeviceCommand(
			DEVICE_A,
			{ kind: "call_prepare", phoneNumber: "+306900000000" },
			2_000,
			db,
		)
		expect(
			completePhoneDeviceCommand(
				{ id: command.id, status: "executed", message: "late" },
				DEVICE_A,
				command.expires_at,
				db,
			),
		).toBe(true)
		expect(pendingPhoneDeviceCommands(DEVICE_A, command.expires_at, db)).toEqual([])
		expect(phoneDeviceCommandStatus(command.id, db)).toMatchObject({ status: "expired", message: null })
	})

	it("reports expiry truthfully even before the phone performs another sync", () => {
		const command = queuePhoneDeviceCommand(
			DEVICE_A,
			{ kind: "call_prepare", phoneNumber: "+306900000000" },
			2_000,
			db,
		)
		expect(phoneDeviceCommandStatus(command.id, db, command.expires_at)).toMatchObject({
			status: "expired",
			completed_at: command.expires_at,
		})
	})
})
