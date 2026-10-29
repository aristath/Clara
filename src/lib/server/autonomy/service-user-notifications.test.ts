import { chatStore } from "../chat/file-store"
import { describe, expect, it, vi } from "vitest"
import type { Settings } from "$lib/types/settings"
import type { AutonomyTurnInput } from "./service"

const { createEventStore } = await import("../events/store")
const { postUserNotification } = await import("../notifications/system-channel")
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
		const events = createEventStore(":memory:")
		const runTurn = vi.fn((_input: AutonomyTurnInput) => Promise.resolve("noticed"))
		const now = new Date(2030, 0, 14, 12, 0, 0).getTime()
		postUserNotification({ message: "User-1 notification", now: now - 2_000 }, chatStore("user1"))
		postUserNotification({ message: "User-2 notification", now: now - 1_000 }, chatStore("user-2"))
		await events.createItem({ title: "Project planning meeting", at: { year: 2030, month: 1, day: 14, hour: 15 } })

		{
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
		}
	})
})
