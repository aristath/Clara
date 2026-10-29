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
		const now = new Date(2026, 4, 10, 12, 0, 0).getTime()
		postUserNotification({ message: "Ari notification", now: now - 2_000 }, chatStore("ari"))
		postUserNotification({ message: "Dafni notification", now: now - 1_000 }, chatStore("dafni"))
		await events.createItem({ title: "Appointment", at: { year: 2026, month: 5, day: 10, hour: 17 } })

		{
			await runAutonomyTick({
				kind: "user",
				userId: "dafni",
				settings,
				eventHandle: events,
				now,
				isAgentBusy: () => false,
				runTurn,
			})

			const prompt = runTurn.mock.calls[0]?.[0].prompt ?? ""
			expect(prompt).toContain("Dafni notification")
			expect(prompt).not.toContain("Ari notification")
		}
	})
})
