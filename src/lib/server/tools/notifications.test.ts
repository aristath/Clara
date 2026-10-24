import { beforeEach, describe, expect, it, vi } from "vitest"

const postUserNotification = vi.fn(() => ({ messageId: 7 }))

vi.mock("../notifications/system-channel", () => ({ postUserNotification }))

const { notificationTools } = await import("./notifications")

describe("notify_user", () => {
	beforeEach(() => {
		postUserNotification.mockClear()
	})

	it("posts the message in the web Notifications conversation", async () => {
		const result = await notificationTools[0].execute({ message: "  Bring an umbrella.  " }, {})

		expect(postUserNotification).toHaveBeenCalledWith({ message: "Bring an umbrella." })
		if (typeof result === "string") throw new Error("expected structured tool result")
		expect(result).toMatchObject({ ok: true, data: { messageId: 7 } })
		expect(result.text).toContain("Notifications")
		expect(result.text).not.toContain("Telegram")
	})
})
