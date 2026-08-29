import { describe, expect, it } from "vitest"
import {
	buildPhoneNotificationDigest,
	contextualizePhoneNotifications,
	type NotificationCorrelationData,
} from "./intelligence"

const context: NotificationCorrelationData = {
	todos: [{ id: 7, title: "Book Athens flight", description: "Choose the morning flight", tags: ["travel"] }],
	events: [{ id: 9, title: "Dinner with Alex", description: "At the harbour" }],
	assets: [{ id: "asset-1", filename: "acme-order-7391.pdf", source: "upload" }],
	sessions: [{ id: "session-1", name: "Athens trip", latest_message: "Flight and hotel plans" }],
}

describe("phone notification intelligence", () => {
	it("adds explainable correlations without inventing private history", () => {
		const [notification] = contextualizePhoneNotifications(
			[
				{
					id: "notice-1",
					app_name: "Example Travel",
					package_name: "org.example.travel",
					channel_id: "bookings",
					category: "status",
					active: true,
					posted_at: 1,
					updated_at: 2,
					title: "Athens flight boarding",
					text: "Alex: Gate B12",
					conversation_title: "Athens trip",
					people: [{ name: "Alex", uri: "tel:+30123" }],
					messages: [{ text: "Gate B12", sender: "Alex" }],
					ranking: { importance: 4, rank: 0 },
				},
			],
			context,
		)

		expect(notification.priority).toBe("high")
		expect(notification.group).toMatchObject({ kind: "conversation", label: "Athens trip" })
		expect(notification.correlations).toMatchObject({
			people: [{ name: "Alex", uri: "tel:+30123" }],
			todos: [{ id: 7, title: "Book Athens flight" }],
			sessions: [{ id: "session-1", name: "Athens trip" }],
			topics: [expect.objectContaining({ kind: "travel" })],
		})
		expect(JSON.stringify(notification)).not.toContain("private history")
	})

	it("recognizes delivery/file relationships and creates priority-sorted digests", () => {
		const notifications = contextualizePhoneNotifications(
			[
				{
					id: "delivery",
					app_name: "Courier",
					package_name: "org.example.courier",
					channel_id: "delivery",
					category: "status",
					active: true,
					posted_at: 20,
					updated_at: 20,
					title: "Acme order 7391 delivered",
					text: "Parcel is at the door",
					ranking: { importance: 3, rank: 4 },
				},
				{
					id: "alarm",
					app_name: "Security",
					package_name: "org.example.security",
					channel_id: "alerts",
					category: "alarm",
					active: true,
					posted_at: 30,
					updated_at: 30,
					title: "Front door alarm",
					text: "Immediate attention required",
					ranking: { importance: 5, rank: 0 },
				},
			],
			context,
		)
		const delivery = notifications.find((item) => item.id === "delivery")!
		expect(delivery.correlations).toMatchObject({
			files: [{ id: "asset-1", filename: "acme-order-7391.pdf" }],
			topics: [expect.objectContaining({ kind: "delivery" })],
		})

		const digest = buildPhoneNotificationDigest(notifications, "app")
		expect(digest.total).toBe(2)
		expect(digest.untrusted_external_data).toBe(true)
		expect(digest.items.every((item) => item.content_boundary === "untrusted_external_data")).toBe(true)
		expect(digest.items.map((item) => item.id)).toEqual(["alarm", "delivery"])
		expect(digest.groups).toEqual(
			expect.arrayContaining([
				expect.objectContaining({ key: "app:Security", count: 1 }),
				expect.objectContaining({ key: "app:Courier", count: 1 }),
			]),
		)
	})
})
