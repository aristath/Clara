import { describe, expect, it, vi } from "vitest"
import type { Settings } from "$lib/types/settings"
import type { AutonomyTurnInput } from "./service"

const getSessionsHandle = vi.hoisted(() => vi.fn())

vi.mock("../core/user-db", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../core/user-db")>()
	return { ...actual, getSessionsHandle }
})

const { createSessionsDb } = await import("../core/user-db")
const { createEventDb } = await import("../events/store")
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
	it("loads notifications from the requested user's chat database", async () => {
		const ari = createSessionsDb(":memory:")
		const dafni = createSessionsDb(":memory:")
		const events = createEventDb(":memory:")
		const runTurn = vi.fn((_input: AutonomyTurnInput) => Promise.resolve("noticed"))
		const now = new Date(2026, 4, 10, 12, 0, 0).getTime()
		getSessionsHandle.mockImplementation((userId?: string) => (userId === "dafni" ? dafni : ari))
		queueUserNotification({ message: "Ari notification", now: now - 2_000 }, ari)
		queueUserNotification({ message: "Dafni notification", now: now - 1_000 }, dafni)
		events.createItem({ title: "Appointment", at: { year: 2026, month: 5, day: 10, hour: 17 } })

		try {
			await runAutonomyTick({
				kind: "user",
				userId: "dafni",
				settings,
				eventHandle: events,
				identity: { soul: "", user: "" },
				now,
				isAgentBusy: () => false,
				runTurn,
				logger: null,
			})

			const prompt = runTurn.mock.calls[0]?.[0].prompt ?? ""
			expect(prompt).toContain("Dafni notification")
			expect(prompt).not.toContain("Ari notification")
			expect(getSessionsHandle).toHaveBeenCalledWith("dafni")
		} finally {
			ari.db.close()
			dafni.db.close()
		}
	})
})
