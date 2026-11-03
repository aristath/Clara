import { beforeEach, describe, expect, it, vi } from "vitest"

const postUserNotification = vi.fn((_input: { message: string; dedupeKey?: string; now?: number }) => ({
	messageId: 7,
}))

vi.mock("../notifications/system-channel", () => ({ postUserNotification }))

const { notificationTools } = await import("./notifications")

describe("notify_user", () => {
	beforeEach(() => {
		postUserNotification.mockClear()
	})

	it("posts the message in the web Notifications conversation", async () => {
		const result = await notificationTools[0].execute({ message: "  Bring an umbrella.  " }, {})

		expect(postUserNotification.mock.calls).toHaveLength(1)
		const input = postUserNotification.mock.calls[0][0]
		expect(input.message).toBe("Bring an umbrella.")
		expect(typeof input.dedupeKey).toBe("string")
		expect(typeof input.now).toBe("number")
		if (typeof result === "string") throw new Error("expected structured tool result")
		expect(result).toMatchObject({ ok: true, data: { messageId: 7 } })
		expect(result.text).toContain("Notifications")
		expect(result.text).not.toContain("Telegram")
	})
})
