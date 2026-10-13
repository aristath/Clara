import { afterEach, beforeEach, describe, expect, it } from "vitest"
import type { Database as DatabaseType } from "better-sqlite3"
import { createUserStateDb } from "$lib/server/core/user-db"
import { queuePhoneNotificationCommand } from "./commands"
import {
	configurePhoneNotificationHistory,
	phoneNotificationRetentionDays,
	prunePhoneNotificationHistory,
	purgePhoneNotificationHistory,
	purgePhoneNotificationsForDevice,
	removePhoneNotification,
	type StoredPhoneNotification,
	upsertPhoneNotification,
} from "./store"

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
		category: "msg",
		title: "Alex",
		text: "Dinner at seven?",
		conversationTitle: "Plans",
		people: [{ name: "Alex", uri: "tel:+300000000" }],
		messages: [{ sender: "Alex", text: "Dinner at seven?", timestamp: 1_000 }],
		postedAt: 1_000,
		observedAt: 1_100,
		...overrides,
	}
}

describe("phone notification history", () => {
	let db: DatabaseType

	beforeEach(() => {
		db = createUserStateDb(":memory:").db
	})

	afterEach(() => db.close())

	it("keeps current state and append-only lifecycle events per paired device", () => {
		const first = upsertPhoneNotification(capture(), DEVICE_A, db)
		expect(first).toMatchObject({ id: ID, active: 1, posted_at: 1_000, updated_at: 1_100 })
		expect(first.searchable_text).toContain("Dinner at seven?")

		const updated = upsertPhoneNotification(
			capture({ lifecycle: "updated", text: "Dinner at eight.", observedAt: 2_000 }),
			DEVICE_A,
			db,
		)
		expect(updated.posted_at).toBe(1_000)
		expect(updated.updated_at).toBe(2_000)
		expect(updated.searchable_text).toContain("Dinner at eight.")
		expect(db.prepare(`SELECT event_type FROM phone_notification_events ORDER BY event_id`).pluck().all()).toEqual([
			"posted",
			"updated",
		])

		upsertPhoneNotification(capture({ text: "Other phone", observedAt: 2_100 }), DEVICE_B, db)
		expect(db.prepare(`SELECT COUNT(*) FROM phone_notifications`).pluck().get()).toBe(2)
	})

	it("never lets delayed lifecycle delivery roll back or resurrect the current snapshot", () => {
		upsertPhoneNotification(capture(), DEVICE_A, db)
		upsertPhoneNotification(
			capture({ lifecycle: "updated", text: "Current content", observedAt: 3_000 }),
			DEVICE_A,
			db,
		)
		upsertPhoneNotification(
			capture({ lifecycle: "updated", text: "Delayed content", observedAt: 2_000 }),
			DEVICE_A,
			db,
		)

		let current = db.prepare(`SELECT * FROM phone_notifications`).get() as StoredPhoneNotification
		expect(current).toMatchObject({ active: 1, updated_at: 3_000 })
		expect(JSON.parse(current.payload_json)).toMatchObject({ text: "Current content", observedAt: 3_000 })
		expect(removePhoneNotification({ id: ID, removedAt: 2_500, reason: 2 }, DEVICE_A, db)).toBe(false)
		current = db.prepare(`SELECT * FROM phone_notifications`).get() as StoredPhoneNotification
		expect(current).toMatchObject({ active: 1, updated_at: 3_000, removed_at: null })

		expect(removePhoneNotification({ id: ID, removedAt: 4_000, reason: 2 }, DEVICE_A, db)).toBe(true)
		upsertPhoneNotification(
			capture({ lifecycle: "updated", text: "Delayed before removal", observedAt: 3_500 }),
			DEVICE_A,
			db,
		)

		current = db.prepare(`SELECT * FROM phone_notifications`).get() as StoredPhoneNotification
		expect(current).toMatchObject({ active: 0, updated_at: 4_000, removed_at: 4_000 })
		expect(JSON.parse(current.payload_json)).toMatchObject({ text: "Current content", observedAt: 3_000 })
		expect(db.prepare(`SELECT COUNT(*) FROM phone_notification_events`).pluck().get()).toBe(5)
	})

	it("records removal without erasing searchable history", () => {
		upsertPhoneNotification(capture(), DEVICE_A, db)
		expect(
			removePhoneNotification({ id: ID, removedAt: 3_000, reason: 1, reasonName: "click" }, DEVICE_A, db),
		).toBe(true)
		const row = db.prepare(`SELECT * FROM phone_notifications`).get() as StoredPhoneNotification
		expect(row).toMatchObject({ active: 0, removed_at: 3_000, removal_reason: 1 })
		expect(row.searchable_text).toContain("Alex")
		expect(
			db.prepare(`SELECT event_type FROM phone_notification_events ORDER BY event_id DESC LIMIT 1`).pluck().get(),
		).toBe("removed")
		expect(removePhoneNotification({ id: ID, removedAt: 3_000, reason: 1 }, DEVICE_A, db)).toBe(false)
		expect(removePhoneNotification({ id: ID, removedAt: 4_000, reason: 1 }, DEVICE_B, db)).toBe(false)
	})

	it("prunes only inactive history outside retention and cascades its events", () => {
		upsertPhoneNotification(capture(), DEVICE_A, db)
		removePhoneNotification({ id: ID, removedAt: 2_000, reason: 2 }, DEVICE_A, db)
		upsertPhoneNotification(
			capture({ id: "b30d285e-cc41-4bd9-a3a1-15fd13b55b32", observedAt: 2_100 }),
			DEVICE_A,
			db,
		)

		expect(prunePhoneNotificationHistory(10_000, db, 5_000)).toBe(1)
		expect(db.prepare(`SELECT COUNT(*) FROM phone_notifications`).pluck().get()).toBe(1)
		expect(db.prepare(`SELECT COUNT(*) FROM phone_notification_events`).pluck().get()).toBe(1)
	})

	it("stores a bounded per-device retention policy and prunes only that device", () => {
		upsertPhoneNotification(capture(), DEVICE_A, db)
		removePhoneNotification({ id: ID, removedAt: 2_000, reason: 2 }, DEVICE_A, db)
		upsertPhoneNotification(capture({ observedAt: 1_200 }), DEVICE_B, db)
		removePhoneNotification({ id: ID, removedAt: 2_100, reason: 2 }, DEVICE_B, db)

		const result = configurePhoneNotificationHistory({ retentionDays: 7 }, DEVICE_A, 8 * 24 * 60 * 60_000, db)

		expect(result).toEqual({ retentionDays: 7, pruned: 1 })
		expect(phoneNotificationRetentionDays(DEVICE_A, db)).toBe(7)
		expect(phoneNotificationRetentionDays(DEVICE_B, db)).toBe(30)
		expect(db.prepare(`SELECT device_pubkey FROM phone_notifications`).pluck().all()).toEqual([DEVICE_B])
		expect(() => configurePhoneNotificationHistory({ retentionDays: 0 }, DEVICE_A, 3_000, db)).toThrow(
			"notification_retention_invalid",
		)
		expect(() => configurePhoneNotificationHistory({ retentionDays: 3651 }, DEVICE_A, 3_000, db)).toThrow(
			"notification_retention_invalid",
		)
	})

	it("purges authenticated history without touching another paired phone", () => {
		upsertPhoneNotification(capture({ clearable: true }), DEVICE_A, db)
		upsertPhoneNotification(capture({ text: "Other phone" }), DEVICE_B, db)
		queuePhoneNotificationCommand({ notificationId: ID, action: "dismiss", devicePubkey: DEVICE_A }, 1_500, db)
		configurePhoneNotificationHistory({ retentionDays: 90 }, DEVICE_A, 2_000, db)

		expect(purgePhoneNotificationHistory({ scope: "all" }, DEVICE_A, db)).toEqual({ deleted: 1 })
		expect(db.prepare(`SELECT device_pubkey FROM phone_notifications`).pluck().all()).toEqual([DEVICE_B])
		expect(db.prepare(`SELECT COUNT(*) FROM phone_notification_events`).pluck().get()).toBe(1)
		expect(db.prepare(`SELECT COUNT(*) FROM phone_notification_commands`).pluck().get()).toBe(0)
		expect(phoneNotificationRetentionDays(DEVICE_A, db)).toBe(90)
		expect(() => purgePhoneNotificationHistory({ scope: "active" }, DEVICE_A, db)).toThrow(
			"notification_purge_scope_invalid",
		)

		expect(purgePhoneNotificationsForDevice(DEVICE_A, db)).toEqual({ notifications: 0, preferences: 1 })
		expect(phoneNotificationRetentionDays(DEVICE_A, db)).toBe(30)
	})

	it("rejects unbounded or malformed authenticated input", () => {
		expect(() => upsertPhoneNotification(capture(), "short", db)).toThrow("device_identity_invalid")
		expect(() => upsertPhoneNotification(capture({ packageName: "not a package" }), DEVICE_A, db)).toThrow(
			"notification_packageName_invalid",
		)
		expect(() => upsertPhoneNotification(capture({ lifecycle: "deleted" }), DEVICE_A, db)).toThrow(
			"notification_lifecycle_invalid",
		)
		expect(() => upsertPhoneNotification(capture({ text: "x".repeat(140_000) }), DEVICE_A, db)).toThrow(
			"notification_payload_too_large",
		)
	})
})
