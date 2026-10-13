import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { createUserStateDb } from "$lib/server/core/user-db"
import { acknowledgeMobileNotifications, enqueueMobileNotification, pendingMobileNotifications } from "./store"

describe("mobile notification store", () => {
	let handle: ReturnType<typeof createUserStateDb>

	beforeEach(() => {
		handle = createUserStateDb(":memory:")
	})

	afterEach(() => {
		handle.db.close()
	})

	it("queues idempotently and acknowledges per device", () => {
		const id = enqueueMobileNotification(
			{
				dedupeKey: "chat:run-1",
				kind: "chat",
				title: "General",
				body: "First version",
				destination: "CHAT",
				entityId: "session-1",
				createdAt: 100,
				expiresAt: 10_000,
			},
			handle,
		)
		expect(
			enqueueMobileNotification(
				{
					dedupeKey: "chat:run-1",
					kind: "chat",
					title: "General",
					body: "Final version",
					destination: "CHAT",
					entityId: "session-1",
					createdAt: 101,
					expiresAt: 10_000,
				},
				handle,
			),
		).toBe(id)
		expect(pendingMobileNotifications("phone-a", 200, handle)).toMatchObject([{ id, body: "Final version" }])
		expect(acknowledgeMobileNotifications("phone-a", [id, id], 300, handle)).toBe(1)
		expect(pendingMobileNotifications("phone-a", 400, handle)).toEqual([])
		expect(pendingMobileNotifications("phone-b", 400, handle)).toHaveLength(1)
		expect(acknowledgeMobileNotifications("phone-a", [id], 500, handle)).toBe(0)
	})

	it("delivers device-scoped notices only to their intended phone", () => {
		const now = 10_000
		const id = enqueueMobileNotification(
			{
				dedupeKey: "automation:one",
				kind: "proactive",
				title: "Arrived home",
				body: "The arrival automation is ready.",
				destination: "AUTOMATION",
				devicePubkey: "phone-a",
				createdAt: now,
			},
			handle,
		)

		expect(pendingMobileNotifications("phone-a", now, handle).map((row) => row.id)).toEqual([id])
		expect(pendingMobileNotifications("phone-b", now, handle)).toEqual([])
	})

	it("drops expired rows and rejects empty notification content", () => {
		enqueueMobileNotification(
			{
				dedupeKey: "old",
				kind: "proactive",
				title: "Clara",
				body: "Old",
				destination: "CHAT",
				createdAt: 100,
				expiresAt: 200,
			},
			handle,
		)
		expect(pendingMobileNotifications("phone", 201, handle)).toEqual([])
		expect(() =>
			enqueueMobileNotification(
				{
					dedupeKey: "empty",
					kind: "proactive",
					title: "Clara",
					body: "   ",
					destination: "CHAT",
				},
				handle,
			),
		).toThrow("body is required")
	})
})
