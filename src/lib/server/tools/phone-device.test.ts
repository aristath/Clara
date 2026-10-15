import { testAppRoot } from "$lib/server/core/app-store/test-support"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import type { AppHandle } from "$lib/server/core/app-store"
import { createAppStore } from "$lib/server/core/app-store"
import { createUserStateDb } from "$lib/server/core/user-db"
import {
	listAvailablePhoneDevices,
	queuePhoneAppOpen,
	queuePhoneAlarm,
	queuePhoneAccessibilityWorkflow,
	queuePhoneCall,
	queuePhoneCallPlace,
	queuePhoneClipboardRead,
	queuePhoneClipboardWrite,
	queuePhoneDoNotDisturb,
	queuePhoneEmailCompose,
	queuePhoneFlashlight,
	queuePhoneContactOpen,
	queuePhoneDocumentOpen,
	queuePhoneLinkOpen,
	queuePhoneMediaControl,
	queuePhoneMessage,
	queuePhoneTimer,
	queuePhoneVolume,
	queuePhoneSettingsOpen,
} from "./phone-device"

describe("phone device tools", () => {
	let app: AppHandle
	let userDb: ReturnType<typeof createUserStateDb>

	beforeEach(() => {
		app = createAppStore(testAppRoot())
		userDb = createUserStateDb(":memory:")
	})

	afterEach(() => {
		app.close()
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

	it("queues direct call placement as a separate biometric action", () => {
		const id = app.registerDevice("phone-a-public-key", "Nothing Phone", "user-1")!
		const command = queuePhoneCallPlace({ phone_number: "+306900000000" }, "user-1", app, userDb.db)

		expect(command).toMatchObject({
			device_id: id,
			kind: "call_place",
			status: "pending_confirmation",
			confirmation_policy: "biometric",
		})
		const payload = userDb.db.prepare(`SELECT payload_json FROM phone_device_commands`).pluck().get()
		expect(JSON.parse(String(payload))).toEqual({ phone_number: "+306900000000" })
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

	it("queues locally confirmed flashlight, volume, media, and Do Not Disturb actions", () => {
		const id = app.registerDevice("phone-a-public-key", "Nothing Phone", "user-1")!
		const flashlight = queuePhoneFlashlight({ enabled: true }, "user-1", app, userDb.db)
		const volume = queuePhoneVolume({ stream: "media", action: "set", level_percent: 35 }, "user-1", app, userDb.db)
		const media = queuePhoneMediaControl(
			{ action: "pause", package_name: "com.example.player" },
			"user-1",
			app,
			userDb.db,
		)
		const dnd = queuePhoneDoNotDisturb({ mode: "alarms_only" }, "user-1", app, userDb.db)

		for (const command of [flashlight, volume, media, dnd]) {
			expect(command).toMatchObject({
				device_id: id,
				status: "pending_confirmation",
				confirmation_policy: "always",
			})
		}
		const payloads = userDb.db
			.prepare(`SELECT kind, payload_json FROM phone_device_commands ORDER BY created_at, rowid`)
			.all()
			.map((row) => {
				const value = row as { kind: string; payload_json: string }
				return { kind: value.kind, payload: JSON.parse(value.payload_json) as unknown }
			})
		expect(payloads).toEqual([
			{ kind: "flashlight_set", payload: { enabled: true } },
			{ kind: "volume_adjust", payload: { stream: "media", action: "set", level_percent: 35 } },
			{ kind: "media_control", payload: { action: "pause", package_name: "com.example.player" } },
			{ kind: "dnd_set", payload: { mode: "alarms_only" } },
		])
	})

	it("rejects ambiguous or unsafe direct device actions before queueing", () => {
		app.registerDevice("phone-a-public-key", "Nothing Phone", "user-1")!
		expect(() => queuePhoneFlashlight({}, "user-1", app, userDb.db)).toThrow("flashlight_state_required")
		expect(() =>
			queuePhoneVolume({ stream: "system", action: "set", level_percent: 50 }, "user-1", app, userDb.db),
		).toThrow("volume_stream_invalid")
		expect(() => queuePhoneVolume({ stream: "media", action: "set" }, "user-1", app, userDb.db)).toThrow(
			"volume_level_invalid",
		)
		expect(() =>
			queuePhoneVolume({ stream: "media", action: "raise", level_percent: 50 }, "user-1", app, userDb.db),
		).toThrow("volume_level_unexpected")
		expect(() => queuePhoneMediaControl({ action: "seek" }, "user-1", app, userDb.db)).toThrow("media_action_invalid")
		expect(() =>
			queuePhoneMediaControl({ action: "play", package_name: "https://evil.test" }, "user-1", app, userDb.db),
		).toThrow("media_package_invalid")
		expect(() => queuePhoneDoNotDisturb({ mode: "forever" }, "user-1", app, userDb.db)).toThrow("dnd_mode_invalid")
		expect(userDb.db.prepare(`SELECT COUNT(*) FROM phone_device_commands`).pluck().get()).toBe(0)
	})

	it("queues canonical app settings link email and contact destinations", () => {
		const id = app.registerDevice("phone-a-public-key", "Nothing Phone", "user-1")!
		const commands = [
			queuePhoneAppOpen({ package_name: "com.example.notes" }, "user-1", app, userDb.db),
			queuePhoneSettingsOpen({ page: "app_details", package_name: "com.example.notes" }, "user-1", app, userDb.db),
			queuePhoneLinkOpen({ url: "https://example.com/notes" }, "user-1", app, userDb.db),
			queuePhoneEmailCompose(
				{ to: ["ada@example.com"], subject: "Notes", body: "Reviewed draft" },
				"user-1",
				app,
				userDb.db,
			),
			queuePhoneContactOpen({ contact_id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa" }, "user-1", app, userDb.db),
		]
		for (const command of commands) {
			expect(command).toMatchObject({
				device_id: id,
				status: "pending_confirmation",
				confirmation_policy: "always",
			})
		}
		expect(userDb.db.prepare(`SELECT kind FROM phone_device_commands ORDER BY created_at, rowid`).all()).toEqual([
			{ kind: "app_open" },
			{ kind: "settings_open" },
			{ kind: "link_open" },
			{ kind: "email_compose" },
			{ kind: "contact_open" },
		])
	})

	it("queues a validated workspace document for local download and open review", async () => {
		const id = app.registerDevice("phone-a-public-key", "Nothing Phone", "user-1")!
		const command = await queuePhoneDocumentOpen(
			{ source: "workspace", path: "notes/readme.txt" },
			"user-1",
			app,
			userDb.db,
			{
				workspace: (path) => Promise.resolve({ path, sha256: undefined }),
				asset: () => null,
			},
		)
		expect(command).toMatchObject({
			device_id: id,
			kind: "document_open",
			status: "pending_confirmation",
			confirmation_policy: "always",
		})
		expect(
			JSON.parse(userDb.db.prepare(`SELECT payload_json FROM phone_device_commands`).pluck().get() as string),
		).toEqual({
			source: "workspace",
			path: "notes/readme.txt",
		})
	})

	it("binds immutable assets to their Core checksum and rejects missing documents", async () => {
		app.registerDevice("phone-a-public-key", "Nothing Phone", "user-1")!
		const asset = await queuePhoneDocumentOpen({ source: "asset", asset_id: "asset-1" }, "user-1", app, userDb.db, {
			workspace: () => Promise.resolve(null),
			asset: (id) => (id === "asset-1" ? { id, sha256: "cd".repeat(32) } : null),
		})
		expect(
			JSON.parse(userDb.db.prepare(`SELECT payload_json FROM phone_device_commands`).pluck().get() as string),
		).toEqual({
			source: "asset",
			asset_id: "asset-1",
			expected_sha256: "cd".repeat(32),
		})
		expect(asset.kind).toBe("document_open")

		await expect(
			queuePhoneDocumentOpen({ source: "workspace", path: "missing.txt" }, "user-1", app, userDb.db, {
				workspace: () => Promise.resolve(null),
				asset: () => null,
			}),
		).rejects.toThrow("document_not_found")
		await expect(
			queuePhoneDocumentOpen({ source: "asset", asset_id: "missing" }, "user-1", app, userDb.db, {
				workspace: () => Promise.resolve(null),
				asset: () => null,
			}),
		).rejects.toThrow("document_not_found")
	})

	it("rejects unsafe destination tool arguments before queueing", () => {
		app.registerDevice("phone-a-public-key", "Nothing Phone", "user-1")!
		expect(() => queuePhoneAppOpen({ package_name: "not a package" }, "user-1", app, userDb.db)).toThrow(
			"app_package_invalid",
		)
		expect(() => queuePhoneSettingsOpen({ page: "secrets" }, "user-1", app, userDb.db)).toThrow(
			"settings_page_invalid",
		)
		expect(() => queuePhoneLinkOpen({ url: "javascript:alert(1)" }, "user-1", app, userDb.db)).toThrow(
			"link_url_invalid",
		)
		expect(() => queuePhoneEmailCompose({ to: ["bad"] }, "user-1", app, userDb.db)).toThrow("email_to_invalid")
		expect(() => queuePhoneContactOpen({ contact_id: "1" }, "user-1", app, userDb.db)).toThrow(
			"phone_contact_id_invalid",
		)
		expect(userDb.db.prepare(`SELECT COUNT(*) FROM phone_device_commands`).pluck().get()).toBe(0)
	})

	it("queues clipboard read and exact sensitive write reviews", () => {
		const id = app.registerDevice("phone-a-public-key", "Nothing Phone", "user-1")!
		const exact = "  private token\n"
		const read = queuePhoneClipboardRead({}, "user-1", app, userDb.db)
		const write = queuePhoneClipboardWrite({ text: exact, sensitive: true }, "user-1", app, userDb.db)
		expect(read).toMatchObject({ device_id: id, kind: "clipboard_read", confirmation_policy: "always" })
		expect(write).toMatchObject({ device_id: id, kind: "clipboard_write", confirmation_policy: "always" })
		const rows = userDb.db
			.prepare(`SELECT kind, payload_json FROM phone_device_commands ORDER BY created_at, rowid`)
			.all() as { kind: string; payload_json: string }[]
		expect(rows.map((row) => ({ kind: row.kind, payload: JSON.parse(row.payload_json) as unknown }))).toEqual([
			{ kind: "clipboard_read", payload: {} },
			{ kind: "clipboard_write", payload: { text: exact, sensitive: true } },
		])
	})

	it("rejects invalid clipboard tool arguments before queueing", () => {
		app.registerDevice("phone-a-public-key", "Nothing Phone", "user-1")!
		expect(() => queuePhoneClipboardWrite({ text: "" }, "user-1", app, userDb.db)).toThrow()
		expect(() => queuePhoneClipboardWrite({ text: "ok", sensitive: "maybe" }, "user-1", app, userDb.db)).toThrow()
		expect(userDb.db.prepare(`SELECT COUNT(*) FROM phone_device_commands`).pluck().get()).toBe(0)
	})

	it("accepts clear string device IDs and clipboard boolean representations", () => {
		const id = app.registerDevice("phone-a-public-key", "Nothing Phone", "user-1")!
		expect(
			queuePhoneClipboardWrite(
				{ device_id: String(id), text: "plain", sensitive: "False" },
				"user-1",
				app,
				userDb.db,
			),
		).toMatchObject({ device_id: id })
		expect(
			queuePhoneClipboardWrite(
				{ device_id: String(id), text: "private", sensitive: "yes" },
				"user-1",
				app,
				userDb.db,
			),
		).toMatchObject({ device_id: id })
		const rows = userDb.db.prepare(`SELECT payload_json FROM phone_device_commands ORDER BY rowid`).all() as {
			payload_json: string
		}[]
		expect(rows.map((row) => JSON.parse(row.payload_json) as unknown)).toEqual([
			{ text: "plain", sensitive: false },
			{ text: "private", sensitive: true },
		])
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
