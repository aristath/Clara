import { createNotificationStore } from "../notifications/store"
import { chatStore } from "../chat/file-store"
import { describe, expect, it, vi } from "vitest"
import type { Settings } from "$lib/types/settings"
import type { AutonomyTurnInput } from "./service"

const getUserStateHandle = vi.hoisted(() => vi.fn())

vi.mock("../core/user-db", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../core/user-db")>()
	return { ...actual, getUserStateHandle }
})

const { createUserStateDb } = await import("../core/user-db")
const { createEventStore } = await import("../events/store")
const { queueUserNotification } = await import("../notifications/system-channel")
const { runAutonomyTick } = await import("./service")

const settings: Settings = {
	llmBaseUrl: "http://localhost:8080/v1",
	llmApiKey: "local",
	defaultModel: "model",
	mcpServers: [],
	contextSize: 0,
	workspace: "/tmp",
}

describe("per-user autonomy notification context", () => {
	it("loads notifications from the requested user's conversation files", async () => {
		const user1 = createUserStateDb(":memory:")
		const user2 = createUserStateDb(":memory:")
		const events = createEventStore(":memory:")
		const runTurn = vi.fn((_input: AutonomyTurnInput) => Promise.resolve("noticed"))
		const now = new Date(2030, 0, 14, 12, 0, 0).getTime()
		getUserStateHandle.mockImplementation((userId?: string) => (userId === "user-2" ? user2 : user1))
		queueUserNotification(
			{ message: "User-1 notification", now: now - 2_000 },
			createNotificationStore(":memory:", { chats: chatStore("user1") }),
		)
		queueUserNotification(
			{ message: "User-2 notification", now: now - 1_000 },
			createNotificationStore(":memory:", { chats: chatStore("user-2") }),
		)
		events.createItem({ title: "Project planning meeting", at: { year: 2030, month: 1, day: 14, hour: 15 } })

		try {
			await runAutonomyTick({
				kind: "user",
				userId: "user-2",
				settings,
				eventHandle: events,
				now,
				isAgentBusy: () => false,
				runTurn,
			})

			const prompt = runTurn.mock.calls[0]?.[0].prompt ?? ""
			expect(prompt).toContain("User-2 notification")
			expect(prompt).not.toContain("User-1 notification")
		} finally {
			user1.db.close()
			user2.db.close()
		}
	})
})
