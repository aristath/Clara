import { afterEach, beforeEach, describe, expect, it } from "vitest"
import type { Database as DatabaseType } from "better-sqlite3"
import { createSessionsDb } from "$lib/server/core/user-db"
import { removePhoneNotification, upsertPhoneNotification } from "../phone-notifications/store"
import { searchPhoneNotifications } from "./phone-notifications"

const DEVICE = "device-a-public-key"

describe("phone notification search", () => {
	let db: DatabaseType

	beforeEach(() => {
		db = createSessionsDb(":memory:").db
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

	afterEach(() => db.close())

	it("returns bounded public data with text, source, date, and active filters", () => {
		expect(searchPhoneNotifications({ query: "dinner", active: true }, db)).toEqual([
			expect.objectContaining({
				app_name: "Example Chat",
				title: "Alex",
				text: "Dinner at seven?",
				content_intent: true,
				clearable: true,
			}),
		])
		expect(searchPhoneNotifications({ package_name: "org.example.mail", active: false }, db)).toHaveLength(1)
		expect(searchPhoneNotifications({ since: "1970-01-01T00:00:03Z" }, db)).toHaveLength(1)
	})

	it("rejects unbounded limits and inverted date ranges", () => {
		expect(() => searchPhoneNotifications({ limit: 101 }, db)).toThrow("limit_invalid")
		expect(() =>
			searchPhoneNotifications({ since: "2026-08-26T10:00:00Z", until: "2026-08-26T09:00:00Z" }, db),
		).toThrow("date_range_invalid")
	})
})
