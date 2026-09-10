import { beforeEach, describe, expect, it, vi } from "vitest"

const queueUserNotification = vi.fn(() => ({ notificationId: 42, messageId: 7 }))

vi.mock("../notifications/system-channel", () => ({ queueUserNotification }))

const { notificationTools } = await import("./notifications")

describe("notify_user", () => {
	beforeEach(() => {
		queueUserNotification.mockClear()
	})

	it("queues the message for paired devices through the system notification service", async () => {
		const result = await notificationTools[0].execute({ message: "  Bring an umbrella.  ", silent: true }, {})

		expect(queueUserNotification).toHaveBeenCalledWith({ message: "Bring an umbrella.", silent: true })
		if (typeof result === "string") throw new Error("expected structured tool result")
		expect(result).toMatchObject({ ok: true, data: { notificationId: 42 } })
		expect(result.text).toContain("paired devices")
		expect(result.text).not.toContain("Telegram")
	})
})
