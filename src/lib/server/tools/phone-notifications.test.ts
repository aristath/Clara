import { testAppRoot } from "$lib/server/core/app-store/test-support"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import type { PhoneNotificationStore } from "$lib/server/phone-notifications/persistence"
import { testPhoneNotificationStore } from "$lib/server/phone-notifications/test-support"
import { createAppStore, type AppHandle } from "$lib/server/core/app-store"
import { __setTodoHandleForTests, createTodoStore, type TodoHandle } from "$lib/server/todos/store"
import { removePhoneNotification, upsertPhoneNotification } from "../phone-notifications/store"
import {
	queuePhoneNotificationAction,
	createPhoneNotificationReminder,
	searchPhoneNotifications,
	searchPhoneNotificationsForUser,
} from "./phone-notifications"

const DEVICE = "device-a-public-key"
const DEVICE_B = "device-b-public-key"

describe("phone notification search", () => {
	let db: PhoneNotificationStore
	let app: AppHandle
	let todos: TodoHandle

	beforeEach(() => {
		db = testPhoneNotificationStore()
		app = createAppStore(testAppRoot())
		todos = createTodoStore(":memory:")
		__setTodoHandleForTests(todos)
		upsertPhoneNotification(
			{
				id: "8eb4de64-8725-4d4b-8855-0ea8f96c7921",
				lifecycle: "posted",
				packageName: "org.example.chat",
				appName: "Example Chat",
				channelId: "messages",
				title: "Alex",
				text: "Dinner at seven?",
				contentIntent: true,
				clearable: true,
				actions: [
					{
						id: "0",
						title: "Reply",
						remoteInput: true,
						remoteInputs: [{ resultKey: "reply", freeForm: true }],
					},
				],
				postedAt: 1_000,
				observedAt: 2_000,
			},
			DEVICE,
			db,
		)
		upsertPhoneNotification(
			{
				id: "b30d285e-cc41-4bd9-a3a1-15fd13b55b32",
				lifecycle: "posted",
				packageName: "org.example.mail",
				appName: "Example Mail",
				channelId: "mail",
				title: "Receipt",
				text: "Your order shipped",
				postedAt: 3_000,
				observedAt: 4_000,
			},
			DEVICE,
			db,
		)
		removePhoneNotification({ id: "b30d285e-cc41-4bd9-a3a1-15fd13b55b32", removedAt: 5_000, reason: 1 }, DEVICE, db)
	})

	afterEach(() => {
		db.files.close()
		app.close()
		todos.close()
		__setTodoHandleForTests(null)
	})

	it("returns bounded public data with text, source, date, and active filters", () => {
		const notifications = searchPhoneNotifications({ query: "dinner", active: true }, db)
		expect(notifications).toHaveLength(1)
		expect(notifications[0]).toMatchObject({
			app_name: "Example Chat",
			title: "Alex",
			text: "Dinner at seven?",
			content_intent: true,
			clearable: true,
			content_boundary: "untrusted_external_data",
		})
		expect(notifications[0]?.provenance).toMatchObject({
			source: "android_notification_listener",
			sensitivity: "notification_content",
			untrusted: true,
		})
		expect(searchPhoneNotifications({ package_name: "org.example.mail", active: false }, db)).toHaveLength(1)
		expect(searchPhoneNotifications({ since: "1970-01-01T00:00:03Z" }, db)).toHaveLength(1)
	})

	it("rejects unbounded limits and inverted date ranges", () => {
		expect(() => searchPhoneNotifications({ limit: 101 }, db)).toThrow("limit_invalid")
		expect(() =>
			searchPhoneNotifications({ since: "2026-08-26T10:00:00Z", until: "2026-08-26T09:00:00Z" }, db),
		).toThrow("date_range_invalid")
	})

	it("scopes search and actions to an explicit live phone without exposing its public key", () => {
		const first = app.registerDevice(DEVICE, "Nothing Phone", "user-1")!
		const second = app.registerDevice(DEVICE_B, "Tablet", "user-1")!
		upsertPhoneNotification(
			{
				id: "8eb4de64-8725-4d4b-8855-0ea8f96c7921",
				lifecycle: "posted",
				packageName: "org.example.chat",
				appName: "Example Chat",
				channelId: "messages",
				text: "Tablet copy",
				contentIntent: true,
				postedAt: 1_000,
				observedAt: 6_000,
			},
			DEVICE_B,
			db,
		)

		const found = searchPhoneNotificationsForUser({ device_id: second }, "user-1", app, db)
		expect(found).toHaveLength(1)
		expect(found[0]).toMatchObject({ device_id: second, device_label: "Tablet", text: "Tablet copy" })
		expect(found[0]?.provenance).toMatchObject({ device_id: second, device_label: "Tablet", untrusted: true })
		expect(found[0]).not.toHaveProperty("device_pubkey")
		expect(() =>
			queuePhoneNotificationAction(
				{ notification_id: "8eb4de64-8725-4d4b-8855-0ea8f96c7921", action: "open" },
				"user-1",
				app,
				db,
			),
		).toThrow("notification_device_required")
		const command = queuePhoneNotificationAction(
			{
				notification_id: "8eb4de64-8725-4d4b-8855-0ea8f96c7921",
				action: "open",
				device_id: second,
			},
			"user-1",
			app,
			db,
		)
		expect(command.device_pubkey).toBe(DEVICE_B)
		expect(command.device_pubkey).not.toBe(DEVICE)
		expect(first).not.toBe(second)
	})

	it("creates a normal-priority Clara todo reminder linked to the exact phone and notification", () => {
		const deviceId = app.registerDevice(DEVICE, "Nothing Phone", "user-1")!
		const item = createPhoneNotificationReminder(
			{
				notification_id: "8eb4de64-8725-4d4b-8855-0ea8f96c7921",
				device_id: deviceId,
				due_at: { year: 2026, month: 8, day: 27, hour: 9 },
			},
			"user-1",
			app,
			db,
		)

		expect(item).toMatchObject({
			title: "Follow up: Alex",
			description: "Alex — Dinner at seven?",
			priority: "normal",
			tags: ["notification"],
			dueAt: { year: 2026, month: 8, day: 27, hour: 9 },
			metadata: {
				source: "phone_notification",
				notificationId: "8eb4de64-8725-4d4b-8855-0ea8f96c7921",
				deviceId,
				packageName: "org.example.chat",
			},
		})
	})
})
