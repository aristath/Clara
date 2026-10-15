import { afterEach, beforeEach, describe, expect, it } from "vitest"
import type { PhoneNotificationStore } from "$lib/server/phone-notifications/persistence"
import { testPhoneNotificationStore } from "$lib/server/phone-notifications/test-support"
import { upsertPhoneNotification } from "./store"
import {
	completePhoneNotificationCommand,
	pendingPhoneNotificationCommands,
	phoneNotificationCommandStatus,
	queuePhoneNotificationCommand,
} from "./commands"

const DEVICE_A = "device-a-public-key"
const DEVICE_B = "device-b-public-key"
const ID = "8eb4de64-8725-4d4b-8855-0ea8f96c7921"

function capture(overrides: Record<string, unknown> = {}): Record<string, unknown> {
	return {
		id: ID,
		lifecycle: "posted",
		packageName: "org.example.chat",
		appName: "Example Chat",
		channelId: "messages",
		title: "Alex",
		text: "Dinner at seven?",
		contentIntent: true,
		clearable: true,
		actions: [
			{ id: "0", title: "Reply", remoteInput: true, remoteInputs: [{ resultKey: "reply", freeForm: true }] },
			{ id: "1", title: "Mark read", remoteInput: false },
		],
		postedAt: 1_000,
		observedAt: 1_100,
		...overrides,
	}
}

describe("phone notification command queue", () => {
	let db: PhoneNotificationStore

	beforeEach(() => {
		db = testPhoneNotificationStore()
		upsertPhoneNotification(capture(), DEVICE_A, db)
	})

	afterEach(() => db.files.close())

	it("queues every supported action for local phone confirmation", () => {
		const open = queuePhoneNotificationCommand({ notificationId: ID, action: "open" }, 2_000, db)
		const dismiss = queuePhoneNotificationCommand({ notificationId: ID, action: "dismiss" }, 2_001, db)
		const snooze = queuePhoneNotificationCommand(
			{ notificationId: ID, action: "snooze", snoozeMs: 15 * 60_000 },
			2_002,
			db,
		)
		const reply = queuePhoneNotificationCommand(
			{ notificationId: ID, action: "invoke", actionId: "0", inputText: "Eight works." },
			2_003,
			db,
		)

		expect([open, dismiss, snooze, reply].map((command) => command.status)).toEqual([
			"pending_confirmation",
			"pending_confirmation",
			"pending_confirmation",
			"pending_confirmation",
		])
		expect(pendingPhoneNotificationCommands(DEVICE_A, 2_004, db)).toHaveLength(4)
		expect(pendingPhoneNotificationCommands(DEVICE_B, 2_004, db)).toEqual([])
	})

	it("validates current platform capabilities before queuing", () => {
		expect(() =>
			queuePhoneNotificationCommand(
				{ notificationId: ID, action: "invoke", actionId: "1", inputText: "not allowed" },
				2_000,
				db,
			),
		).toThrow("notification_reply_unavailable")
		expect(() =>
			queuePhoneNotificationCommand({ notificationId: ID, action: "snooze", snoozeMs: 1_000 }, 2_000, db),
		).toThrow("notification_snooze_invalid")
		expect(() =>
			queuePhoneNotificationCommand({ notificationId: ID, action: "invoke", actionId: "missing" }, 2_000, db),
		).toThrow("notification_action_unavailable")
		expect(() =>
			queuePhoneNotificationCommand({ notificationId: ID, action: "invoke", actionId: "0" }, 2_000, db),
		).toThrow("notification_reply_required")
	})

	it("requires device scope when the same Android notification id exists on multiple phones", () => {
		upsertPhoneNotification(capture({ text: "Phone B" }), DEVICE_B, db)
		expect(() => queuePhoneNotificationCommand({ notificationId: ID, action: "open" }, 2_000, db)).toThrow(
			"notification_device_required",
		)
		const command = queuePhoneNotificationCommand(
			{ notificationId: ID, action: "open", devicePubkey: DEVICE_B },
			2_001,
			db,
		)
		expect(command.device_pubkey).toBe(DEVICE_B)
	})

	it("deduplicates only identical pending requests", () => {
		const first = queuePhoneNotificationCommand(
			{ notificationId: ID, action: "invoke", actionId: "0", inputText: "One" },
			2_000,
			db,
		)
		const replay = queuePhoneNotificationCommand(
			{ notificationId: ID, action: "invoke", actionId: "0", inputText: "One" },
			2_100,
			db,
		)
		const different = queuePhoneNotificationCommand(
			{ notificationId: ID, action: "invoke", actionId: "0", inputText: "Two" },
			2_200,
			db,
		)

		expect(replay.id).toBe(first.id)
		expect(different.id).not.toBe(first.id)
	})

	it("accepts terminal results only from the command's authenticated device", () => {
		const command = queuePhoneNotificationCommand(
			{ notificationId: ID, action: "dismiss", requestedBy: "user:user-1:assistant" },
			2_000,
			db,
		)
		expect(completePhoneNotificationCommand({ id: command.id, status: "executed" }, DEVICE_B, 2_100, db)).toBe(
			false,
		)
		expect(completePhoneNotificationCommand({ id: command.id, status: "denied" }, DEVICE_A, 2_200, db)).toBe(true)
		expect(pendingPhoneNotificationCommands(DEVICE_A, 2_300, db)).toEqual([])
		expect(phoneNotificationCommandStatus(command.id, db)).toMatchObject({
			id: command.id,
			status: "denied",
			completed_at: 2_200,
			requested_by: "user:user-1:assistant",
			completed_by: "android_device",
			confirmation_policy: "always",
		})
	})

	it("expires unconfirmed commands without delivering stale actions", () => {
		const command = queuePhoneNotificationCommand({ notificationId: ID, action: "open" }, 2_000, db)
		expect(
			completePhoneNotificationCommand(
				{ id: command.id, status: "executed", message: "late" },
				DEVICE_A,
				2_000 + 10 * 60_000,
				db,
			),
		).toBe(true)
		expect(pendingPhoneNotificationCommands(DEVICE_A, 2_000 + 10 * 60_000, db)).toEqual([])
		expect(db.metadata("commands")[0]?.status).toBe("expired")
		expect(phoneNotificationCommandStatus(command.id, db)?.message).toBeNull()
	})
})
