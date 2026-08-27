import { afterEach, beforeEach, describe, expect, it } from "vitest"
import type { Database as DatabaseType } from "better-sqlite3"
import { createSessionsDb } from "$lib/server/core/user-db"
import { configurePhoneContext, upsertPhoneContextObservations } from "$lib/server/phone-context/store"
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

	it("queues complete contact drafts for native review without provider identifiers", () => {
		const create = queuePhoneDeviceCommand(
			DEVICE_A,
			{
				kind: "contact_create",
				draft: {
					displayName: "Ada Lovelace",
					phones: [{ value: "+44 20 1234", label: "mobile" }],
					emails: [{ value: "ada@example.com", label: "work" }],
					organization: "Analytical Engines",
					jobTitle: "Programmer",
					notes: "Introduced by Charles",
					birthday: "--12-10",
					relationships: [{ name: "Charles Babbage", label: "colleague" }],
				},
			},
			2_000,
			db,
		)
		const edit = queuePhoneDeviceCommand(
			DEVICE_A,
			{
				kind: "contact_edit",
				contactId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
				draft: { emails: [{ value: "ada@lovelace.example" }] },
			},
			2_001,
			db,
		)

		expect(pendingPhoneDeviceCommands(DEVICE_A, 2_002, db)).toEqual([
			expect.objectContaining({
				id: create.id,
				kind: "contact_create",
				display_name: "Ada Lovelace",
				phones: [{ value: "+44 20 1234", label: "mobile" }],
				emails: [{ value: "ada@example.com", label: "work" }],
				organization: "Analytical Engines",
				job_title: "Programmer",
				notes: "Introduced by Charles",
				birthday: "--12-10",
				relationships: [{ name: "Charles Babbage", label: "colleague" }],
			}),
			expect.objectContaining({
				id: edit.id,
				kind: "contact_edit",
				contact_id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
				emails: [{ value: "ada@lovelace.example" }],
			}),
		])
		expect(create.payload_json).not.toContain("content://")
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
		expect(() => queuePhoneDeviceCommand(DEVICE_A, { kind: "contact_create", draft: {} }, 2_000, db)).toThrow(
			"contact_content_required",
		)
		expect(() =>
			queuePhoneDeviceCommand(
				DEVICE_A,
				{ kind: "contact_create", draft: { emails: [{ value: "not an email" }] } },
				2_000,
				db,
			),
		).toThrow("contact_email_invalid")
		expect(() =>
			queuePhoneDeviceCommand(DEVICE_A, { kind: "contact_create", draft: { birthday: "2025-02-29" } }, 2_000, db),
		).toThrow("contact_birthday_invalid")
		expect(() =>
			queuePhoneDeviceCommand(
				DEVICE_A,
				{ kind: "contact_create", draft: { displayName: `Ada${String.fromCharCode(0)}Lovelace` } },
				2_000,
				db,
			),
		).toThrow("contact_display_name_invalid")
		expect(() =>
			queuePhoneDeviceCommand(
				DEVICE_A,
				{ kind: "contact_create", draft: { notes: "First line\nSecond line" } },
				2_000,
				db,
			),
		).not.toThrow()
		expect(() =>
			queuePhoneDeviceCommand(
				DEVICE_A,
				{ kind: "contact_edit", contactId: "content://contacts/1", draft: { displayName: "Ada" } },
				2_000,
				db,
			),
		).toThrow("phone_contact_id_invalid")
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

	it("queues preauthorized current-location collection separately from confirmed navigation", () => {
		const location = queuePhoneDeviceCommand(
			DEVICE_A,
			{ kind: "location_current", precision: "approximate" },
			2_000,
			db,
		)
		const navigation = queuePhoneDeviceCommand(
			DEVICE_A,
			{ kind: "navigation_prepare", query: "Central station", mode: "navigate" },
			2_001,
			db,
		)

		expect(location).toMatchObject({ status: "pending_execution", confirmation_policy: "preauthorized" })
		expect(navigation).toMatchObject({ status: "pending_confirmation", confirmation_policy: "always" })
		expect(pendingPhoneDeviceCommands(DEVICE_A, 2_002, db)).toEqual([
			expect.objectContaining({
				id: location.id,
				kind: "location_current",
				precision: "approximate",
				confirmation_policy: "preauthorized",
			}),
			expect.objectContaining({
				id: navigation.id,
				kind: "navigation_prepare",
				query: "Central station",
				mode: "navigate",
				confirmation_policy: "always",
			}),
		])
		configurePhoneContext(
			{
				locationMode: "on_demand",
				precision: "approximate",
				activityEnabled: false,
				deviceStateEnabled: false,
				bluetoothEnabled: false,
				approvedBluetoothDevices: [],
				retentionDays: 30,
				sampleIntervalMinutes: 30,
			},
			DEVICE_A,
			2_010,
			db,
		)
		upsertPhoneContextObservations(
			{
				observations: [
					{
						id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
						schemaVersion: 1,
						kind: "location",
						observedAt: 2_050,
						source: "android",
						provenance: "fused_location",
						sensitivity: "approximate_location",
						data: {
							latitude: 51.5,
							longitude: -0.12,
							accuracyMeters: 120,
							precision: "approximate",
							provider: "fused",
							isMock: false,
							captureReason: "current_request",
						},
					},
				],
			},
			DEVICE_A,
			2_090,
			db,
		)
		expect(
			completePhoneDeviceCommand(
				{
					id: location.id,
					status: "executed",
					observation_id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
				},
				DEVICE_A,
				2_100,
				db,
			),
		).toBe(true)
		expect(phoneDeviceCommandStatus(location.id, db)).toMatchObject({
			status: "executed",
			observation_id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
		})
	})

	it("rejects arbitrary navigation URIs and incomplete location results", () => {
		expect(() =>
			queuePhoneDeviceCommand(
				DEVICE_A,
				{ kind: "navigation_prepare", query: "https://evil.test", mode: "navigate" },
				2_000,
				db,
			),
		).toThrow("navigation_query_invalid")
		const location = queuePhoneDeviceCommand(
			DEVICE_A,
			{ kind: "location_current", precision: "precise" },
			2_000,
			db,
		)
		expect(completePhoneDeviceCommand({ id: location.id, status: "executed" }, DEVICE_A, 2_100, db)).toBe(false)
		expect(phoneDeviceCommandStatus(location.id, db, 2_200)).toMatchObject({ status: "pending_execution" })
	})
})
