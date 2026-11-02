import { afterEach, expect, it, vi } from "vitest"
import { startAutonomy, stopAutonomy } from "./service"
import { autonomySchedules } from "./schedule"
import * as topics from "./topics"
import * as settingsModule from "../core/settings"
import * as users from "../core/users"

afterEach(async () => {
	await stopAutonomy()
	vi.restoreAllMocks()
	vi.useRealTimers()
})
it("continues observing healthy generic and user schedules when topic storage is unavailable", async () => {
	vi.useFakeTimers()
	vi.setSystemTime(100000)
	const settings = await settingsModule.loadSettings()
	vi.spyOn(settingsModule, "loadSettings").mockResolvedValue({
		...settings,
		subconsciousEnabled: true,
		autonomy: {
			generic: { enabled: true, intervalMs: 600000, minIdleMs: 0 },
			user: { enabled: true, intervalMs: 600000, minIdleMs: 0 },
		},
	})
	vi.spyOn(users, "loadProfiles").mockResolvedValue([{ id: "user-1", label: "User 1" }])
	vi.spyOn(topics, "listTopics").mockImplementation(() => {
		throw new Error("Topic directory unavailable")
	})
	const diagnostic = vi.spyOn(console, "error").mockImplementation(() => undefined)
	startAutonomy()
	await vi.advanceTimersByTimeAsync(5)
	expect(autonomySchedules.read({ kind: "generic", userId: "clara" })).toMatchObject({
		nextWakeAt: 700000,
		cycle: null,
	})
	expect(autonomySchedules.read({ kind: "user", userId: "user-1" })).toMatchObject({ nextWakeAt: 700000, cycle: null })
	expect(diagnostic).toHaveBeenCalledWith("Autonomy topic discovery deferred:", "Topic directory unavailable")
})
it("continues generic autonomy observation when profile discovery is unavailable", async () => {
	vi.useFakeTimers()
	vi.setSystemTime(200000)
	const settings = await settingsModule.loadSettings()
	vi.spyOn(settingsModule, "loadSettings").mockResolvedValue({
		...settings,
		subconsciousEnabled: true,
		autonomy: {
			generic: { enabled: true, intervalMs: 600000, minIdleMs: 0 },
			user: { enabled: true, intervalMs: 600000, minIdleMs: 0 },
		},
	})
	vi.spyOn(users, "loadProfiles").mockRejectedValue(new Error("Profiles unavailable"))
	const diagnostic = vi.spyOn(console, "error").mockImplementation(() => undefined)
	startAutonomy()
	await vi.advanceTimersByTimeAsync(5)
	expect(autonomySchedules.read({ kind: "generic", userId: "clara" })?.cycle).toBeNull()
	expect(diagnostic).toHaveBeenCalledWith("Autonomy profile discovery deferred:", "Profiles unavailable")
})
