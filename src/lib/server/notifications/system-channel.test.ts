import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { createSessionsDb } from "$lib/server/core/user-db"
import { displayText, parseStoredContent } from "$lib/types/chat"
import { SYSTEM_NOTIFICATIONS_SESSION_ID, loadRecentNotifications, queueUserNotification } from "./system-channel"

describe("system notification channel", () => {
	let handle: ReturnType<typeof createSessionsDb>

	beforeEach(() => {
		handle = createSessionsDb(":memory:")
	})

	afterEach(() => {
		handle.db.close()
	})

	it("creates one system session and records each queued notification", () => {
		const first = queueUserNotification({ message: "First notice", now: 100 }, handle)
		const second = queueUserNotification({ message: "Second notice", silent: true, now: 200 }, handle)

		expect(first.notificationId).toBeGreaterThan(0)
		expect(second.notificationId).toBeGreaterThan(first.notificationId)
		expect(handle.db.prepare(`SELECT id, name, created_at, updated_at FROM sessions`).all()).toEqual([
			{
				id: SYSTEM_NOTIFICATIONS_SESSION_ID,
				name: SYSTEM_NOTIFICATIONS_SESSION_ID,
				created_at: 100,
				updated_at: 200,
			},
		])
		const messages = handle.db.prepare(`SELECT role, content, created_at FROM messages ORDER BY id`).all() as {
			role: string
			content: string
			created_at: number
		}[]
		expect(
			messages.map((message) => ({
				role: message.role,
				text: displayText(parseStoredContent(message.content)),
				created_at: message.created_at,
			})),
		).toEqual([
			{ role: "assistant", text: "First notice", created_at: 100 },
			{ role: "assistant", text: "Second notice", created_at: 200 },
		])
		expect(
			handle.db.prepare(`SELECT body, silent, created_at FROM mobile_notifications ORDER BY id`).all(),
		).toEqual([
			{ body: "First notice", silent: 0, created_at: 100 },
			{ body: "Second notice", silent: 1, created_at: 200 },
		])
	})

	it("returns only the five newest notifications in chronological order", () => {
		for (let index = 1; index <= 6; index += 1) {
			queueUserNotification({ message: `Notice ${index}`, now: index * 100 }, handle)
		}

		expect(loadRecentNotifications(handle)).toEqual([
			{ text: "Notice 2", createdAt: 200 },
			{ text: "Notice 3", createdAt: 300 },
			{ text: "Notice 4", createdAt: 400 },
			{ text: "Notice 5", createdAt: 500 },
			{ text: "Notice 6", createdAt: 600 },
		])
	})

	it("does not leave a session or message behind when queueing fails", () => {
		handle.db.exec(`
			CREATE TRIGGER reject_test_notification
			BEFORE INSERT ON mobile_notifications
			BEGIN
				SELECT RAISE(ABORT, 'queue failed');
			END
		`)

		expect(() => queueUserNotification({ message: "Never sent", now: 100 }, handle)).toThrow("queue failed")
		expect(handle.db.prepare(`SELECT COUNT(*) AS count FROM sessions`).get()).toEqual({ count: 0 })
		expect(handle.db.prepare(`SELECT COUNT(*) AS count FROM messages`).get()).toEqual({ count: 0 })
	})
})
