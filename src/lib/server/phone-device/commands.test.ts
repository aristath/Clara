import { afterEach, beforeEach, describe, expect, it } from "vitest"
import type { Database as DatabaseType } from "better-sqlite3"
import { createUserStateDb } from "$lib/server/core/user-db"
import { configurePhoneContext, upsertPhoneContextObservations } from "$lib/server/phone-context/store"
import {
	acknowledgePhoneDeviceCommand,
	cancelPhoneDeviceCommand,
	cancelPhoneDeviceCommandsForDevice,
	completePhoneDeviceCommand,
	pendingPhoneDeviceCommands,
	phoneDeviceCommandAudit,
	phoneDeviceCommandStatus,
	queuePhoneDeviceCommand,
} from "./commands"

const DEVICE_A = "device-a-public-key"
const DEVICE_B = "device-b-public-key"

describe("phone device command queue", () => {
	let db: DatabaseType

	beforeEach(() => {
		db = createUserStateDb(":memory:").db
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

	it("keeps call preparation distinct from biometric direct placement", () => {
		const prepare = queuePhoneDeviceCommand(
			DEVICE_A,
			{ kind: "call_prepare", phoneNumber: "+30 690 000 0000" },
			2_000,
			db,
		)
		const place = queuePhoneDeviceCommand(
			DEVICE_A,
			{ kind: "call_place", phoneNumber: "+30 690 000 0000" },
			2_001,
			db,
		)

		expect(prepare).toMatchObject({ status: "pending_confirmation", confirmation_policy: "always" })
		expect(place).toMatchObject({ status: "pending_confirmation", confirmation_policy: "biometric" })
		expect(place.id).not.toBe(prepare.id)
		expect(pendingPhoneDeviceCommands(DEVICE_A, 2_002, db)).toEqual([
			expect.objectContaining({ id: prepare.id, kind: "call_prepare" }),
			expect.objectContaining({ id: place.id, kind: "call_place" }),
		])
	})

	it("queues complete contact changes for automatic native sync without provider identifiers", () => {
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
				expectedProviderFingerprint: "a".repeat(64),
				draft: { emails: [{ value: "ada@lovelace.example" }] },
			},
			2_001,
			db,
		)
		expect(create).toMatchObject({ status: "pending_execution", confirmation_policy: "preauthorized" })
		expect(edit).toMatchObject({ status: "pending_execution", confirmation_policy: "preauthorized" })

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
				expected_provider_fingerprint: "a".repeat(64),
				emails: [{ value: "ada@lovelace.example" }],
			}),
		])
		expect(create.payload_json).not.toContain("content://")
	})

	it("preserves explicit empty contact collections as edit clear operations", () => {
		const edit = queuePhoneDeviceCommand(
			DEVICE_A,
			{
				kind: "contact_edit",
				contactId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
				expectedProviderFingerprint: "a".repeat(64),
				draft: { phones: [], emails: [], relationships: [] },
			},
			2_000,
			db,
		)
		expect(JSON.parse(edit.payload_json)).toEqual({
			contact_id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
			expected_provider_fingerprint: "a".repeat(64),
			phones: [],
			emails: [],
			relationships: [],
		})
		expect(() =>
			queuePhoneDeviceCommand(DEVICE_A, { kind: "contact_create", draft: { phones: [] } }, 2_001, db),
		).toThrow("contact_content_required")
	})

	it("preserves explicit null contact scalars as edit clear operations", () => {
		const edit = queuePhoneDeviceCommand(
			DEVICE_A,
			{
				kind: "contact_edit",
				contactId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
				expectedProviderFingerprint: "a".repeat(64),
				draft: { organization: null, jobTitle: null, notes: null, birthday: null },
			},
			2_000,
			db,
		)
		expect(JSON.parse(edit.payload_json)).toEqual({
			contact_id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
			expected_provider_fingerprint: "a".repeat(64),
			organization: null,
			job_title: null,
			notes: null,
			birthday: null,
		})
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
				{
					kind: "contact_edit",
					contactId: "content://contacts/1",
					expectedProviderFingerprint: "a".repeat(64),
					draft: { displayName: "Ada" },
				},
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

	it("uses the automation run as the idempotent command identity", () => {
		const runA = "81000000-0000-4000-8000-000000000001"
		const runB = "81000000-0000-4000-8000-000000000002"
		const first = queuePhoneDeviceCommand(
			DEVICE_A,
			{ kind: "flashlight_set", enabled: true },
			2_000,
			db,
			"automation:rule-a",
			{ automationRunId: runA, automationAuthorized: true },
		)
		const replay = queuePhoneDeviceCommand(
			DEVICE_A,
			{ kind: "flashlight_set", enabled: true },
			2_100,
			db,
			"automation:rule-a",
			{ automationRunId: runA, automationAuthorized: true },
		)
		const distinctRun = queuePhoneDeviceCommand(
			DEVICE_A,
			{ kind: "flashlight_set", enabled: true },
			2_200,
			db,
			"automation:rule-a",
			{ automationRunId: runB, automationAuthorized: true },
		)

		expect(first.automation_run_id).toBe(runA)
		expect(first).toMatchObject({ status: "pending_execution", confirmation_policy: "preauthorized" })
		expect(replay.id).toBe(first.id)
		expect(distinctRun.id).not.toBe(first.id)
		expect(() =>
			queuePhoneDeviceCommand(
				DEVICE_A,
				{ kind: "flashlight_set", enabled: false },
				2_300,
				db,
				"automation:rule-a",
				{ automationRunId: runA, automationAuthorized: true },
			),
		).toThrow("automation_phone_command_conflict")
	})

	it("records offer, receipt, cancellation, and terminal-safe audit history", () => {
		const command = queuePhoneDeviceCommand(
			DEVICE_A,
			{ kind: "call_prepare", phoneNumber: "+306900000000" },
			2_000,
			db,
			"user:user-1:assistant",
		)
		expect(phoneDeviceCommandAudit(command.id, db).map((row) => row.event)).toEqual(["queued"])

		expect(pendingPhoneDeviceCommands(DEVICE_A, 2_100, db)).toEqual([
			expect.objectContaining({ id: command.id, status: "pending_confirmation", automation_run_id: null }),
		])
		pendingPhoneDeviceCommands(DEVICE_A, 2_200, db)
		expect(phoneDeviceCommandStatus(command.id, db, 2_200)).toMatchObject({
			first_offered_at: 2_100,
			last_offered_at: 2_200,
			delivery_attempts: 2,
		})
		expect(phoneDeviceCommandAudit(command.id, db).map((row) => row.event)).toEqual(["queued", "offered"])

		expect(acknowledgePhoneDeviceCommand({ id: command.id }, DEVICE_B, 2_300, db)).toBe(false)
		expect(acknowledgePhoneDeviceCommand({ id: command.id }, DEVICE_A, 2_301, db)).toBe(true)
		expect(acknowledgePhoneDeviceCommand({ id: command.id }, DEVICE_A, 2_302, db)).toBe(true)
		expect(phoneDeviceCommandStatus(command.id, db, 2_302)).toMatchObject({ acknowledged_at: 2_301 })
		expect(phoneDeviceCommandAudit(command.id, db).map((row) => row.event)).toEqual([
			"queued",
			"offered",
			"acknowledged",
		])

		expect(cancelPhoneDeviceCommand(command.id, "user:user-1:web", 2_400, db)).toBe(true)
		expect(cancelPhoneDeviceCommand(command.id, "user:user-1:web", 2_401, db)).toBe(true)
		expect(pendingPhoneDeviceCommands(DEVICE_A, 2_500, db)).toEqual([])
		expect(completePhoneDeviceCommand({ id: command.id, status: "executed" }, DEVICE_A, 2_600, db)).toBe(false)
		expect(phoneDeviceCommandStatus(command.id, db, 2_600)).toMatchObject({
			status: "cancelled",
			completed_by: "user:user-1:web",
			completed_at: 2_400,
		})
		expect(phoneDeviceCommandAudit(command.id, db).map((row) => row.event)).toEqual([
			"queued",
			"offered",
			"acknowledged",
			"cancelled",
		])
	})

	it("cancels every pending command for a revoked device without touching another phone", () => {
		const phoneA = queuePhoneDeviceCommand(DEVICE_A, { kind: "flashlight_set", enabled: true }, 2_000, db)
		const phoneB = queuePhoneDeviceCommand(DEVICE_B, { kind: "flashlight_set", enabled: true }, 2_001, db)

		expect(cancelPhoneDeviceCommandsForDevice(DEVICE_A, "device_revoke:user-1", 2_100, db)).toBe(1)
		expect(pendingPhoneDeviceCommands(DEVICE_A, 2_101, db)).toEqual([])
		expect(pendingPhoneDeviceCommands(DEVICE_B, 2_101, db)).toEqual([expect.objectContaining({ id: phoneB.id })])
		expect(phoneDeviceCommandStatus(phoneA.id, db, 2_101)).toMatchObject({ status: "cancelled" })
		expect(phoneDeviceCommandAudit(phoneA.id, db).map((row) => row.event)).toEqual(["queued", "cancelled"])
	})

	it("normalizes alarms and timers into locally confirmed durable commands", () => {
		const alarm = queuePhoneDeviceCommand(
			DEVICE_A,
			{ kind: "alarm_set", hour: 6, minutes: 45, message: "Airport", days: [6, 2, 4] },
			2_000,
			db,
		)
		const timer = queuePhoneDeviceCommand(DEVICE_A, { kind: "timer_start", seconds: 90, message: "Tea" }, 2_001, db)

		expect(alarm).toMatchObject({ kind: "alarm_set", confirmation_policy: "always" })
		expect(timer).toMatchObject({ kind: "timer_start", confirmation_policy: "always" })
		expect(pendingPhoneDeviceCommands(DEVICE_A, 2_002, db)).toEqual([
			expect.objectContaining({
				id: alarm.id,
				kind: "alarm_set",
				hour: 6,
				minutes: 45,
				message: "Airport",
				days: [2, 4, 6],
			}),
			expect.objectContaining({ id: timer.id, kind: "timer_start", seconds: 90, message: "Tea" }),
		])
	})

	it("rejects out-of-range and ambiguous clock commands", () => {
		expect(() => queuePhoneDeviceCommand(DEVICE_A, { kind: "alarm_set", hour: -1, minutes: 0 }, 2_000, db)).toThrow(
			"alarm_hour_invalid",
		)
		expect(() => queuePhoneDeviceCommand(DEVICE_A, { kind: "alarm_set", hour: 7, minutes: 60 }, 2_000, db)).toThrow(
			"alarm_minutes_invalid",
		)
		expect(() =>
			queuePhoneDeviceCommand(DEVICE_A, { kind: "alarm_set", hour: 7, minutes: 0, days: [2, 2] }, 2_000, db),
		).toThrow("alarm_days_duplicate")
		expect(() => queuePhoneDeviceCommand(DEVICE_A, { kind: "timer_start", seconds: 0 }, 2_000, db)).toThrow(
			"timer_seconds_invalid",
		)
		expect(() =>
			queuePhoneDeviceCommand(
				DEVICE_A,
				{ kind: "timer_start", seconds: 60, message: "x".repeat(201) },
				2_000,
				db,
			),
		).toThrow("timer_message_invalid")
	})

	it("normalizes direct device controls as exact locally confirmed commands", () => {
		const flashlight = queuePhoneDeviceCommand(DEVICE_A, { kind: "flashlight_set", enabled: false }, 2_000, db)
		const volume = queuePhoneDeviceCommand(
			DEVICE_A,
			{ kind: "volume_adjust", stream: "alarm", action: "set", levelPercent: 80 },
			2_001,
			db,
		)
		const media = queuePhoneDeviceCommand(
			DEVICE_A,
			{ kind: "media_control", action: "next", packageName: "com.example.player" },
			2_002,
			db,
		)
		const dnd = queuePhoneDeviceCommand(DEVICE_A, { kind: "dnd_set", mode: "priority" }, 2_003, db)

		for (const command of [flashlight, volume, media, dnd]) {
			expect(command).toMatchObject({ status: "pending_confirmation", confirmation_policy: "always" })
		}
		expect(pendingPhoneDeviceCommands(DEVICE_A, 2_004, db)).toEqual([
			expect.objectContaining({ id: flashlight.id, kind: "flashlight_set", enabled: false }),
			expect.objectContaining({
				id: volume.id,
				kind: "volume_adjust",
				stream: "alarm",
				action: "set",
				level_percent: 80,
			}),
			expect.objectContaining({
				id: media.id,
				kind: "media_control",
				action: "next",
				package_name: "com.example.player",
			}),
			expect.objectContaining({ id: dnd.id, kind: "dnd_set", mode: "priority" }),
		])
	})

	it("rejects invalid or underspecified direct device controls", () => {
		expect(() =>
			queuePhoneDeviceCommand(
				DEVICE_A,
				{ kind: "flashlight_set", enabled: "yes" as unknown as boolean },
				2_000,
				db,
			),
		).toThrow("flashlight_state_invalid")
		expect(() =>
			queuePhoneDeviceCommand(DEVICE_A, { kind: "volume_adjust", stream: "media", action: "set" }, 2_000, db),
		).toThrow("volume_level_invalid")
		expect(() =>
			queuePhoneDeviceCommand(
				DEVICE_A,
				{ kind: "volume_adjust", stream: "media", action: "raise", levelPercent: 20 },
				2_000,
				db,
			),
		).toThrow("volume_level_unexpected")
		expect(() =>
			queuePhoneDeviceCommand(
				DEVICE_A,
				{ kind: "media_control", action: "play", packageName: "https://evil.test" },
				2_000,
				db,
			),
		).toThrow("media_package_invalid")
		expect(() =>
			queuePhoneDeviceCommand(DEVICE_A, { kind: "dnd_set", mode: "forever" as "off" }, 2_000, db),
		).toThrow("dnd_mode_invalid")
		expect(db.prepare(`SELECT COUNT(*) FROM phone_device_commands`).pluck().get()).toBe(0)
	})

	it("normalizes complete public Android destinations behind local confirmation", () => {
		const app = queuePhoneDeviceCommand(DEVICE_A, { kind: "app_open", packageName: "com.example.notes" }, 3_000, db)
		const settings = queuePhoneDeviceCommand(
			DEVICE_A,
			{ kind: "settings_open", page: "app_notifications", packageName: "com.example.notes" },
			3_001,
			db,
		)
		const link = queuePhoneDeviceCommand(
			DEVICE_A,
			{ kind: "link_open", url: "https://example.com/path?q=hello world" },
			3_002,
			db,
		)
		const email = queuePhoneDeviceCommand(
			DEVICE_A,
			{
				kind: "email_compose",
				to: ["ADA@EXAMPLE.COM"],
				cc: ["charles@example.com"],
				subject: "Analytical Engine",
				body: "Reviewed draft",
			},
			3_003,
			db,
		)
		const contact = queuePhoneDeviceCommand(
			DEVICE_A,
			{ kind: "contact_open", contactId: "AAAAAAAA-AAAA-4AAA-8AAA-AAAAAAAAAAAA" },
			3_004,
			db,
		)

		for (const command of [app, settings, link, email, contact]) {
			expect(command).toMatchObject({ status: "pending_confirmation", confirmation_policy: "always" })
		}
		expect(pendingPhoneDeviceCommands(DEVICE_A, 3_005, db)).toEqual([
			expect.objectContaining({ id: app.id, kind: "app_open", package_name: "com.example.notes" }),
			expect.objectContaining({
				id: settings.id,
				kind: "settings_open",
				page: "app_notifications",
				package_name: "com.example.notes",
			}),
			expect.objectContaining({
				id: link.id,
				kind: "link_open",
				url: "https://example.com/path?q=hello%20world",
			}),
			expect.objectContaining({
				id: email.id,
				kind: "email_compose",
				to: ["ADA@EXAMPLE.COM"],
				cc: ["charles@example.com"],
				subject: "Analytical Engine",
				body: "Reviewed draft",
			}),
			expect.objectContaining({
				id: contact.id,
				kind: "contact_open",
				contact_id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
			}),
		])
	})

	it("normalizes verified workspace and immutable asset document requests", () => {
		const workspace = queuePhoneDeviceCommand(
			DEVICE_A,
			{ kind: "document_open", source: "workspace", path: "reports/Quarter 3.pdf" },
			3_005,
			db,
		)
		const asset = queuePhoneDeviceCommand(
			DEVICE_A,
			{
				kind: "document_open",
				source: "asset",
				assetId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
				expectedSha256: "AB".repeat(32),
			},
			3_006,
			db,
		)

		expect(pendingPhoneDeviceCommands(DEVICE_A, 3_007, db)).toEqual([
			expect.objectContaining({
				id: workspace.id,
				kind: "document_open",
				source: "workspace",
				path: "reports/Quarter 3.pdf",
				confirmation_policy: "always",
			}),
			expect.objectContaining({
				id: asset.id,
				kind: "document_open",
				source: "asset",
				asset_id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
				expected_sha256: "ab".repeat(32),
				confirmation_policy: "always",
			}),
		])
	})

	it("rejects ambiguous unsafe or incomplete Android destinations", () => {
		expect(() =>
			queuePhoneDeviceCommand(DEVICE_A, { kind: "app_open", packageName: "https://evil.test" }, 3_000, db),
		).toThrow("app_package_invalid")
		expect(() =>
			queuePhoneDeviceCommand(DEVICE_A, { kind: "settings_open", page: "app_details" }, 3_000, db),
		).toThrow("settings_package_required")
		expect(() =>
			queuePhoneDeviceCommand(
				DEVICE_A,
				{ kind: "settings_open", page: "wifi", packageName: "com.example.notes" },
				3_000,
				db,
			),
		).toThrow("settings_package_unexpected")
		expect(() =>
			queuePhoneDeviceCommand(DEVICE_A, { kind: "link_open", url: "intent://evil/#Intent;end" }, 3_000, db),
		).toThrow("link_url_invalid")
		expect(() =>
			queuePhoneDeviceCommand(DEVICE_A, { kind: "link_open", url: "https://user:secret@example.com" }, 3_000, db),
		).toThrow("link_url_credentials_forbidden")
		expect(() => queuePhoneDeviceCommand(DEVICE_A, { kind: "email_compose" }, 3_000, db)).toThrow(
			"email_content_required",
		)
		expect(() =>
			queuePhoneDeviceCommand(DEVICE_A, { kind: "email_compose", to: ["not-an-email"] }, 3_000, db),
		).toThrow("email_to_invalid")
		expect(() =>
			queuePhoneDeviceCommand(DEVICE_A, { kind: "contact_open", contactId: "content://contacts/1" }, 3_000, db),
		).toThrow("phone_contact_id_invalid")
		expect(() =>
			queuePhoneDeviceCommand(
				DEVICE_A,
				{ kind: "document_open", source: "workspace", path: "../secrets" },
				3_000,
				db,
			),
		).toThrow("document_path_invalid")
		expect(() =>
			queuePhoneDeviceCommand(
				DEVICE_A,
				{ kind: "document_open", source: "workspace", path: "/etc/passwd" },
				3_000,
				db,
			),
		).toThrow("document_path_invalid")
		expect(() =>
			queuePhoneDeviceCommand(
				DEVICE_A,
				{ kind: "document_open", source: "asset", assetId: "https://evil.test" },
				3_000,
				db,
			),
		).toThrow("document_asset_id_invalid")
		expect(() =>
			queuePhoneDeviceCommand(
				DEVICE_A,
				{ kind: "document_open", source: "asset", assetId: "asset-1", expectedSha256: "not-a-hash" },
				3_000,
				db,
			),
		).toThrow("document_sha256_invalid")
		expect(db.prepare(`SELECT COUNT(*) FROM phone_device_commands`).pluck().get()).toBe(0)
	})

	it("queues exact clipboard review requests and accepts read content only for the matching result", () => {
		const read = queuePhoneDeviceCommand(DEVICE_A, { kind: "clipboard_read" }, 3_100, db)
		const exact = "  first line\nsecond line\t "
		const write = queuePhoneDeviceCommand(
			DEVICE_A,
			{ kind: "clipboard_write", text: exact, sensitive: true },
			3_101,
			db,
		)

		expect(pendingPhoneDeviceCommands(DEVICE_A, 3_102, db)).toEqual([
			expect.objectContaining({ id: read.id, kind: "clipboard_read", confirmation_policy: "always" }),
			expect.objectContaining({
				id: write.id,
				kind: "clipboard_write",
				text: exact,
				sensitive: true,
				confirmation_policy: "always",
			}),
		])
		expect(
			completePhoneDeviceCommand(
				{ id: write.id, status: "executed", clipboard_text: "must not be accepted" },
				DEVICE_A,
				3_200,
				db,
			),
		).toBe(false)
		expect(completePhoneDeviceCommand({ id: read.id, status: "executed" }, DEVICE_A, 3_201, db)).toBe(false)
		expect(
			completePhoneDeviceCommand(
				{ id: read.id, status: "executed", clipboard_text: exact, message: "Clipboard shared" },
				DEVICE_A,
				3_202,
				db,
			),
		).toBe(true)
		expect(phoneDeviceCommandStatus(read.id, db)).toMatchObject({
			status: "executed",
			clipboard_text: exact,
			message: "Clipboard shared",
		})
	})

	it("rejects invalid clipboard requests and result payloads", () => {
		expect(() => queuePhoneDeviceCommand(DEVICE_A, { kind: "clipboard_write", text: "" }, 3_100, db)).toThrow(
			"clipboard_text_required",
		)
		expect(() =>
			queuePhoneDeviceCommand(DEVICE_A, { kind: "clipboard_write", text: "x".repeat(32_769) }, 3_100, db),
		).toThrow("clipboard_text_invalid")
		expect(() =>
			queuePhoneDeviceCommand(DEVICE_A, { kind: "clipboard_write", text: "bad\u0000clip" }, 3_100, db),
		).toThrow("clipboard_text_invalid")
		const read = queuePhoneDeviceCommand(DEVICE_A, { kind: "clipboard_read" }, 3_101, db)
		expect(
			completePhoneDeviceCommand(
				{ id: read.id, status: "executed", clipboard_text: "x".repeat(32_769) },
				DEVICE_A,
				3_200,
				db,
			),
		).toBe(false)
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
			result_content_boundary: "untrusted_external_data",
			result_provenance: {
				source: "android_device_command_result",
				schema_version: 1,
				authenticated_device: true,
				completed_by: "android_device",
				untrusted: true,
			},
		})
		expect(phoneDeviceCommandAudit(command.id, db).map((row) => row.event)).toEqual(["queued", "executed"])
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
		expect(phoneDeviceCommandAudit(command.id, db).map((row) => row.event)).toEqual(["queued", "expired"])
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

	it("queues validated Health Connect writes behind biometric review and requires the created record id", () => {
		const command = queuePhoneDeviceCommand(
			DEVICE_A,
			{ kind: "health_write", record: { recordType: "weight", time: 1_000, values: { kilograms: 74.3 } } },
			2_000,
			db,
			"user:user-1:assistant",
		)
		expect(command).toMatchObject({
			kind: "health_write",
			status: "pending_confirmation",
			confirmation_policy: "biometric",
		})
		expect(pendingPhoneDeviceCommands(DEVICE_A, 2_100, db)).toEqual([
			expect.objectContaining({
				id: command.id,
				kind: "health_write",
				record_type: "weight",
				time: 1_000,
				values: { kilograms: 74.3 },
				confirmation_policy: "biometric",
			}),
		])
		expect(completePhoneDeviceCommand({ id: command.id, status: "executed" }, DEVICE_A, 2_200, db)).toBe(false)
		expect(
			completePhoneDeviceCommand(
				{ id: command.id, status: "executed", health_record_id: "health-connect-record-1" },
				DEVICE_A,
				2_300,
				db,
			),
		).toBe(true)
		expect(phoneDeviceCommandStatus(command.id, db)).toMatchObject({
			status: "executed",
			health_record_id: "health-connect-record-1",
		})
	})

	it("queues a bounded accessibility workflow and elevates sensitive steps to biometric confirmation", () => {
		const command = queuePhoneDeviceCommand(
			DEVICE_A,
			{
				kind: "accessibility_workflow",
				userRequest: "Open the notes app and replace the draft title",
				allowedPackages: ["com.example.notes"],
				steps: [
					{ id: "open", action: "launch", packageName: "com.example.notes" },
					{
						id: "title",
						action: "set_text",
						packageName: "com.example.notes",
						selector: { viewId: "com.example.notes:id/title", className: "android.widget.EditText" },
						text: "Reviewed title",
					},
					{
						id: "save",
						action: "click",
						packageName: "com.example.notes",
						selector: { text: "Publish" },
						risk: "sensitive",
					},
					{
						id: "move",
						action: "gesture",
						packageName: "com.example.notes",
						selector: { viewId: "com.example.notes:id/canvas" },
						gesture: "swipe_left",
						durationMs: 450,
					},
				],
			},
			2_000,
			db,
			"user:user-1:assistant",
		)

		expect(command).toMatchObject({
			kind: "accessibility_workflow",
			status: "pending_confirmation",
			confirmation_policy: "biometric",
		})
		expect(pendingPhoneDeviceCommands(DEVICE_A, 2_100, db)).toEqual([
			expect.objectContaining({
				id: command.id,
				kind: "accessibility_workflow",
				user_request: "Open the notes app and replace the draft title",
				allowed_packages: ["com.example.notes"],
				risk: "sensitive",
				confirmation_policy: "biometric",
				steps: [
					{ id: "open", action: "launch", package_name: "com.example.notes" },
					{
						id: "title",
						action: "set_text",
						package_name: "com.example.notes",
						selector: {
							view_id: "com.example.notes:id/title",
							class_name: "android.widget.EditText",
						},
						text: "Reviewed title",
					},
					{
						id: "save",
						action: "click",
						package_name: "com.example.notes",
						selector: { text: "Publish" },
						risk: "sensitive",
					},
					{
						id: "move",
						action: "gesture",
						package_name: "com.example.notes",
						selector: { view_id: "com.example.notes:id/canvas" },
						gesture: "swipe_left",
						duration_ms: 450,
					},
				],
			}),
		])
	})

	it("rejects ambiguous, cross-package, self-targeting, and unbounded accessibility plans", () => {
		const workflow = (overrides: Record<string, unknown> = {}) => ({
			kind: "accessibility_workflow" as const,
			userRequest: "Tap the requested control",
			allowedPackages: ["com.example.notes"],
			steps: [
				{
					id: "tap",
					action: "click" as const,
					packageName: "com.example.notes",
					selector: { text: "Open" },
				},
			],
			...overrides,
		})

		expect(() =>
			queuePhoneDeviceCommand(DEVICE_A, workflow({ allowedPackages: ["clara.app"] }), 2_000, db),
		).toThrow("accessibility_package_invalid")
		expect(() =>
			queuePhoneDeviceCommand(
				DEVICE_A,
				workflow({
					steps: [
						{
							id: "tap",
							action: "click",
							packageName: "com.other.app",
							selector: { text: "Open" },
						},
					],
				}),
				2_000,
				db,
			),
		).toThrow("accessibility_step_package_not_allowed")
		expect(() =>
			queuePhoneDeviceCommand(
				DEVICE_A,
				workflow({
					steps: [
						{
							id: "tap",
							action: "click",
							packageName: "com.example.notes",
							selector: { className: "android.widget.Button" },
						},
					],
				}),
				2_000,
				db,
			),
		).toThrow("accessibility_selector_identity_required")
		expect(() =>
			queuePhoneDeviceCommand(
				DEVICE_A,
				workflow({
					steps: [
						{
							id: "tap",
							action: "click",
							packageName: "com.example.notes",
							selector: { viewId: "com.other.app:id/open" },
						},
					],
				}),
				2_000,
				db,
			),
		).toThrow("accessibility_view_id_invalid")
		expect(() =>
			queuePhoneDeviceCommand(
				DEVICE_A,
				workflow({
					steps: Array.from({ length: 33 }, (_, index) => ({ ...workflow().steps[0], id: `s-${index}` })),
				}),
				2_000,
				db,
			),
		).toThrow("accessibility_steps_invalid")
	})
})
