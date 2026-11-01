import { loadDeviceSettings, saveDeviceSettings } from "../core/settings"
import { testChatFiles } from "../chat/file-test-support"
import { describe, expect, it, vi, beforeEach } from "vitest"
import { runAutonomyTick, type AutonomyTurnInput } from "./service"
import type { Settings } from "$lib/types/settings"
import { createEventStore } from "../events/store"
import { postUserNotification } from "../notifications/system-channel"
import { createMemoryStore } from "../memory/factory"

vi.mock("../memory/factory", () => ({ createMemoryStore: vi.fn() }))

function fakeSettings(overrides: Partial<Settings> = {}): Settings {
	return {
		llmBaseUrl: "http://localhost:8080/v1",
		llmApiKey: "local",
		defaultModel: "model",
		mcpServers: [],
		contextSize: 0,
		workspace: "/tmp",
		...overrides,
	}
}

describe("autonomy scheduler", () => {
	beforeEach(() => vi.clearAllMocks())

	it("does not schedule a chat while Clara is busy", async () => {
		const runTurn = vi.fn()
		const result = await runAutonomyTick({
			settings: fakeSettings(),
			now: 1500,
			isAgentBusy: () => true,
			runTurn,
		})

		expect(result).toEqual({ ran: false, response: null })
		expect(runTurn).not.toHaveBeenCalled()
	})

	it("schedules a generic chat when idle", async () => {
		const runTurn = vi.fn((_input: AutonomyTurnInput) => Promise.resolve("no action"))
		const sessionsHandle = testChatFiles()
		const result = await runAutonomyTick({
			settings: fakeSettings(),
			sessionsHandle,
			now: 1500,
			isAgentBusy: () => false,
			runTurn,
		})

		expect(result).toEqual({ ran: true, response: "no action" })
		expect(runTurn.mock.calls[0]?.[0]).toMatchObject({ kind: "generic", userId: "clara", now: 1500 })
		expect(typeof runTurn.mock.calls[0]?.[0].prompt).toBe("string")
	})

	it("wakes generic autonomy without sampling memories or replaying sent notifications", async () => {
		const sessionsHandle = testChatFiles()
		postUserNotification(
			{ message: "An old notification that should not become a wake-up agenda", now: 1000 },
			sessionsHandle,
		)
		const runTurn = vi.fn((_input: AutonomyTurnInput) => Promise.resolve("continued"))

		await expect(
			runAutonomyTick({
				settings: fakeSettings(),
				sessionsHandle,
				now: 1500,
				isAgentBusy: () => false,
				runTurn,
			}),
		).resolves.toEqual({ ran: true, response: "continued" })

		const prompt = runTurn.mock.calls[0]?.[0].prompt ?? ""
		expect(prompt).toContain("# My autonomy cadence")
		expect(prompt).not.toContain("From your memory:")
		expect(prompt).not.toContain("Recently sent notifications")
		expect(prompt).not.toContain("An old notification")
		expect(createMemoryStore).not.toHaveBeenCalled()
	})

	it("skips user autonomy when no user-relevant event needs attention", async () => {
		const runTurn = vi.fn()
		const result = await runAutonomyTick({
			kind: "user",
			settings: fakeSettings(),
			eventHandle: createEventStore(":memory:"),
			now: 1500,
			isAgentBusy: () => false,
			runTurn,
		})

		expect(result).toEqual({ ran: false, response: null })
		expect(runTurn).not.toHaveBeenCalled()
	})

	it("does not treat an already-sent notification as a reason to run user autonomy", async () => {
		const sessionsHandle = testChatFiles()
		const runTurn = vi.fn()
		postUserNotification({ message: "Already sent", now: 1000 }, sessionsHandle)

		const result = await runAutonomyTick({
			kind: "user",
			settings: fakeSettings(),
			eventHandle: createEventStore(":memory:"),
			sessionsHandle,
			now: 1500,
			isAgentBusy: () => false,
			runTurn,
		})

		expect(result).toEqual({ ran: false, response: null })
		expect(runTurn).not.toHaveBeenCalled()
	})

	it("schedules a user chat when an event needs attention", async () => {
		const events = createEventStore(":memory:")
		const runTurn = vi.fn((_input: AutonomyTurnInput) => Promise.resolve("noticed"))
		const now = new Date(2030, 0, 14, 12, 0, 0).getTime()
		await events.createItem({
			title: "Project planning meeting",
			description: "John has a project planning meeting today at 15:00 UTC.",
			at: { year: 2030, month: 1, day: 14, hour: 15 },
		})

		const result = await runAutonomyTick({
			kind: "user",
			userId: "user-1",
			settings: fakeSettings(),
			eventHandle: events,
			now,
			isAgentBusy: () => false,
			runTurn,
		})

		expect(result).toEqual({ ran: true, response: "noticed" })
		expect(runTurn.mock.calls[0]?.[0]).toMatchObject({ kind: "user" })
		expect(runTurn.mock.calls[0]?.[0].prompt).toContain("John has a project planning meeting today at 15:00 UTC.")
	})

	it("includes only the five newest sent notifications as context", async () => {
		const events = createEventStore(":memory:")
		const sessionsHandle = testChatFiles()
		const runTurn = vi.fn((_input: AutonomyTurnInput) => Promise.resolve("noticed"))
		const now = new Date(2030, 0, 14, 12, 0, 0).getTime()
		await events.createItem({ title: "Project planning meeting", at: { year: 2030, month: 1, day: 14, hour: 15 } })
		for (let index = 1; index <= 6; index += 1) {
			postUserNotification({ message: `Notice ${index}`, now: now - (7 - index) * 60_000 }, sessionsHandle)
		}

		await runAutonomyTick({
			kind: "user",
			settings: fakeSettings(),
			eventHandle: events,
			sessionsHandle,
			now,
			isAgentBusy: () => false,
			runTurn,
		})

		const prompt = runTurn.mock.calls[0]?.[0].prompt ?? ""
		expect(prompt).not.toContain("Notice 1")
		for (let index = 2; index <= 6; index += 1) expect(prompt).toContain(`Notice ${index}`)
	})

	it("skips the user-reminder turn when no foreground model is configured", async () => {
		const result = await runAutonomyTick({
			kind: "user",
			settings: fakeSettings({ defaultModel: "" }),
			now: 1500,
			isAgentBusy: () => false,
		})
		expect(result).toEqual({ ran: false, response: null })
	})

	it("propagates a scheduled chat failure", async () => {
		const sessionsHandle = testChatFiles()
		await expect(
			runAutonomyTick({
				settings: fakeSettings(),
				sessionsHandle,
				now: 1500,
				isAgentBusy: () => false,
				runTurn: () => Promise.reject(new Error("chat failed")),
			}),
		).rejects.toThrow("chat failed")
	})
})

it("runs a named topic with its own cadence and stops after its file is deleted", async () => {
	const { writeTopic, deleteTopic } = await import("./topics")
	const runTurn = vi.fn<(input: AutonomyTurnInput) => Promise<string>>().mockResolvedValue("An exploration.")
	writeTopic("garden.md", "Questions about the garden.", true)
	try {
		const result = await runAutonomyTick({
			topic: "garden.md",
			settings: fakeSettings(),
			isAgentBusy: () => false,
			runTurn,
		})
		expect(result.ran).toBe(true)
		const turn = runTurn.mock.calls[0][0]
		expect(turn).toMatchObject({ kind: "generic", userId: "clara", topic: "garden.md" })
		expect(turn.prompt).toContain("your subconscious topic: garden.md")
		deleteTopic("garden.md")
		expect(
			(await runAutonomyTick({ topic: "garden.md", settings: fakeSettings(), isAgentBusy: () => false, runTurn }))
				.ran,
		).toBe(false)
		expect(runTurn).toHaveBeenCalledTimes(1)
	} finally {
		deleteTopic("garden.md")
	}
})

it("holds enabled autonomy schedules behind the master switch and resumes without replacing their settings", async () => {
	const previous = loadDeviceSettings()
	const runTurn = vi.fn(() => Promise.resolve("resumed"))
	const options = { settings: fakeSettings(), now: 1500, isAgentBusy: () => false, runTurn }
	try {
		saveDeviceSettings({ ...previous, subconsciousEnabled: false })
		expect(await runAutonomyTick(options)).toEqual({ ran: false, response: null })
		expect(runTurn).not.toHaveBeenCalled()
		saveDeviceSettings({ ...loadDeviceSettings(), subconsciousEnabled: true })
		expect(await runAutonomyTick(options)).toEqual({ ran: true, response: "resumed" })
		expect(runTurn).toHaveBeenCalledOnce()
	} finally {
		saveDeviceSettings(previous)
	}
})
