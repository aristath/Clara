import { describe, expect, it, vi, type Mock } from "vitest"
import { interruptAutonomy, runAutonomyTick, type AutonomyTurnInput } from "./service"
import type { RunLogger } from "../observability/run-logs"
import type { Settings } from "$lib/types/settings"
import { createEventDb } from "../events/store"
import { llmString } from "../llm/strings"
import { createSessionsDb } from "../core/user-db"
import { queueUserNotification } from "../notifications/system-channel"
import { loadHeartbeatInstructions } from "./heartbeat"

vi.mock("./heartbeat", () => ({
	ensureHeartbeatFile: vi.fn(() => Promise.resolve()),
	loadHeartbeatInstructions: vi.fn(() => Promise.resolve("")),
}))

// RunLogger's method-shorthand signatures trip `unbound-method` whenever a mock
// method is referenced for assertions. Typing the mock's methods as plain
// function-typed properties makes those references property accesses, not
// unbound method extractions, while staying assignable to RunLogger.
type MockedRunLogger = RunLogger & {
	log: Mock
	stepLogPath: Mock
	flush: Mock
	finish: Mock
}

function fakeLogger(): MockedRunLogger {
	return {
		runId: "autonomy-run",
		runDir: "/tmp/autonomy-run",
		log: vi.fn(),
		stepLogPath: vi.fn(() => "/tmp/autonomy-run/turn"),
		flush: vi.fn(() => Promise.resolve(undefined)),
		finish: vi.fn(() => Promise.resolve(undefined)),
	}
}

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

describe("autonomy service", () => {
	it("reports no interruption when no autonomy turn is active", () => {
		expect(interruptAutonomy("chat started")).toBe(false)
	})

	it("does not run an autonomy turn while the agent is busy", async () => {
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

	it("runs an autonomy turn when idle even without active events", async () => {
		const runTurn = vi.fn(() => Promise.resolve("no action"))

		const result = await runAutonomyTick({
			settings: fakeSettings(),
			identity: { soul: "", user: "" },
			now: 1500,
			isAgentBusy: () => false,
			runTurn,
			logger: null,
		})

		expect(result).toEqual({ ran: true, response: "no action" })
		expect(runTurn).toHaveBeenCalledWith(
			expect.objectContaining({
				kind: "generic",
				userId: "user-1",
				now: 1500,
				prompt: expect.any(String) as unknown,
			}),
		)
	})

	it("injects HEARTBEAT.md instructions into generic autonomy", async () => {
		const runTurn = vi.fn((_input: AutonomyTurnInput) => Promise.resolve("checked"))

		await runAutonomyTick({
			settings: fakeSettings(),
			identity: { soul: "", user: "" },
			heartbeatInstructions: "- Check whether anything needs quiet attention.",
			now: 1500,
			isAgentBusy: () => false,
			runTurn,
			logger: null,
		})

		const prompt = runTurn.mock.calls[0]?.[0].prompt ?? ""
		expect(prompt).toContain("# HEARTBEAT.md — recurring autonomy instructions")
		expect(prompt).toContain("- Check whether anything needs quiet attention.")
	})

	it("does not inject HEARTBEAT.md instructions into user autonomy", async () => {
		const eventHandle = createEventDb(":memory:")
		const runTurn = vi.fn((_input: AutonomyTurnInput) => Promise.resolve("noticed"))
		const now = new Date(2030, 0, 14, 12, 0, 0).getTime()
		eventHandle.createItem({ title: "Project planning meeting", at: { year: 2030, month: 1, day: 14, hour: 15 } })

		await runAutonomyTick({
			kind: "user",
			settings: fakeSettings(),
			eventHandle,
			identity: { soul: "", user: "" },
			heartbeatInstructions: "- This belongs only in generic autonomy.",
			now,
			isAgentBusy: () => false,
			runTurn,
			logger: null,
		})

		const prompt = runTurn.mock.calls[0]?.[0].prompt ?? ""
		expect(prompt).not.toContain("HEARTBEAT.md")
		expect(prompt).not.toContain("This belongs only in generic autonomy")
	})

	it("keeps generic autonomy running when HEARTBEAT.md cannot be read", async () => {
		const consoleWarn = vi.spyOn(console, "warn").mockImplementation(() => undefined)
		vi.mocked(loadHeartbeatInstructions).mockRejectedValueOnce(new Error("permission denied"))
		const runTurn = vi.fn((_input: AutonomyTurnInput) => Promise.resolve("continued"))

		const result = await runAutonomyTick({
			settings: fakeSettings(),
			identity: { soul: "", user: "" },
			now: 1500,
			isAgentBusy: () => false,
			runTurn,
			logger: null,
		})

		expect(result).toEqual({ ran: true, response: "continued" })
		expect(consoleWarn).toHaveBeenCalledWith("HEARTBEAT.md lookup skipped: permission denied")
		consoleWarn.mockRestore()
	})

	it("skips user autonomy when nothing user-relevant needs attention", async () => {
		const eventHandle = createEventDb(":memory:")
		const runTurn = vi.fn()

		const result = await runAutonomyTick({
			kind: "user",
			settings: fakeSettings(),
			eventHandle,
			identity: { soul: "", user: "" },
			now: 1500,
			isAgentBusy: () => false,
			runTurn,
			logger: null,
		})

		expect(result).toEqual({ ran: false, response: null })
		expect(runTurn).not.toHaveBeenCalled()
	})

	it("does not treat recent notifications as a reason to run user autonomy", async () => {
		const eventHandle = createEventDb(":memory:")
		const sessionsHandle = createSessionsDb(":memory:")
		const runTurn = vi.fn()
		queueUserNotification({ message: "Already sent", now: 1000 }, sessionsHandle)

		const result = await runAutonomyTick({
			kind: "user",
			settings: fakeSettings(),
			eventHandle,
			sessionsHandle,
			identity: { soul: "", user: "" },
			now: 1500,
			isAgentBusy: () => false,
			runTurn,
			logger: null,
		})

		expect(result).toEqual({ ran: false, response: null })
		expect(runTurn).not.toHaveBeenCalled()
		sessionsHandle.db.close()
	})

	it("skips user autonomy when the only event context is in the past", async () => {
		const eventHandle = createEventDb(":memory:")
		const runTurn = vi.fn()
		const now = new Date(2030, 0, 14, 12, 0, 0).getTime()
		eventHandle.createItem({
			title: "Morning appointment",
			description: "This already ended.",
			at: { year: 2030, month: 1, day: 13, hour: 9 },
		})

		const result = await runAutonomyTick({
			kind: "user",
			settings: fakeSettings(),
			eventHandle,
			identity: { soul: "", user: "" },
			now,
			isAgentBusy: () => false,
			runTurn,
			logger: null,
		})

		expect(result).toEqual({ ran: false, response: null })
		expect(runTurn).not.toHaveBeenCalled()
	})

	it("runs user autonomy when events need attention", async () => {
		const eventHandle = createEventDb(":memory:")
		const runTurn = vi.fn(() => Promise.resolve("notified"))
		const now = new Date(2030, 0, 14, 12, 0, 0).getTime()
		eventHandle.createItem({
			title: "Project planning meeting",
			description: "John has a project planning meeting today at 15:00 UTC.",
			at: { year: 2030, month: 1, day: 14, hour: 15 },
		})

		const result = await runAutonomyTick({
			kind: "user",
			settings: fakeSettings(),
			eventHandle,
			identity: { soul: "", user: "" },
			now,
			isAgentBusy: () => false,
			runTurn,
			logger: null,
		})

		expect(result).toEqual({ ran: true, response: "notified" })
		expect(runTurn).toHaveBeenCalledWith(
			expect.objectContaining({
				kind: "user",
				prompt: expect.stringContaining("Current time: 2030-01-14 12:00:00 (Monday)") as unknown,
			}),
		)
		expect(runTurn).toHaveBeenCalledWith(
			expect.objectContaining({
				prompt: expect.stringContaining("John has a project planning meeting today at 15:00 UTC.") as unknown,
			}),
		)
	})

	it("skips default autonomy when no model is configured", async () => {
		const logger = fakeLogger()

		const result = await runAutonomyTick({
			settings: fakeSettings({ defaultModel: "" }),
			identity: { soul: "", user: "" },
			now: 1500,
			isAgentBusy: () => false,
			logger,
		})

		expect(result).toEqual({ ran: false, response: null })
		expect(logger.log).not.toHaveBeenCalled()
		expect(logger.finish).not.toHaveBeenCalled()
	})

	it("includes user-relevant events in the user autonomy context", async () => {
		const eventHandle = createEventDb(":memory:")
		const runTurn = vi.fn((_input: AutonomyTurnInput) => Promise.resolve("noticed"))
		const now = new Date(2030, 0, 14, 12, 0, 0).getTime()
		eventHandle.createItem({
			title: "Project planning meeting",
			description: "John has a project planning meeting today at 15:00 UTC.",
			at: { year: 2030, month: 1, day: 14, hour: 15 },
		})

		const result = await runAutonomyTick({
			kind: "user",
			settings: fakeSettings(),
			eventHandle,
			identity: { soul: "", user: "" },
			now,
			isAgentBusy: () => false,
			runTurn,
			logger: null,
		})

		expect(result).toEqual({ ran: true, response: "noticed" })
		expect(runTurn).toHaveBeenCalledWith(
			expect.objectContaining({
				prompt: expect.stringContaining("John has a project planning meeting today at 15:00 UTC.") as unknown,
			}),
		)
	})

	it("includes the five newest sent notifications in user autonomy context", async () => {
		const eventHandle = createEventDb(":memory:")
		const sessionsHandle = createSessionsDb(":memory:")
		const runTurn = vi.fn((_input: AutonomyTurnInput) => Promise.resolve("noticed"))
		const now = new Date(2030, 0, 14, 12, 0, 0).getTime()
		eventHandle.createItem({ title: "Project planning meeting", at: { year: 2030, month: 1, day: 14, hour: 15 } })
		for (let index = 1; index <= 6; index += 1) {
			queueUserNotification({ message: `Notice ${index}`, now: now - (7 - index) * 60_000 }, sessionsHandle)
		}

		await runAutonomyTick({
			kind: "user",
			settings: fakeSettings(),
			eventHandle,
			sessionsHandle,
			identity: { soul: "", user: "" },
			now,
			isAgentBusy: () => false,
			runTurn,
			logger: null,
		})

		const prompt = runTurn.mock.calls[0]?.[0].prompt ?? ""
		expect(prompt).toContain("# Recently sent notifications")
		expect(prompt).not.toContain("Notice 1")
		for (let index = 2; index <= 6; index += 1) expect(prompt).toContain(`Notice ${index}`)
		expect(prompt.indexOf("Notice 2")).toBeLessThan(prompt.indexOf("Notice 6"))
		sessionsHandle.db.close()
	})

	it("includes recent sent notifications in generic autonomy context", async () => {
		const sessionsHandle = createSessionsDb(":memory:")
		const runTurn = vi.fn((_input: AutonomyTurnInput) => Promise.resolve("noticed"))
		queueUserNotification({ message: "Generic context notice", now: 1000 }, sessionsHandle)

		await runAutonomyTick({
			settings: fakeSettings(),
			sessionsHandle,
			identity: { soul: "", user: "" },
			now: 1500,
			isAgentBusy: () => false,
			runTurn,
			logger: null,
		})

		expect(runTurn).toHaveBeenCalledWith(
			expect.objectContaining({ prompt: expect.stringContaining("Generic context notice") as unknown }),
		)
		sessionsHandle.db.close()
	})

	it("keeps generic autonomy running when the seed picker is unavailable", async () => {
		const logger = fakeLogger()
		const runTurn = vi.fn(() => Promise.resolve("continued"))
		const now = new Date(2030, 0, 14, 12, 0, 0).getTime()

		const result = await runAutonomyTick({
			settings: fakeSettings(),
			identity: { soul: "", user: "" },
			now,
			isAgentBusy: () => false,
			runTurn,
			logger,
		})

		expect(result).toEqual({ ran: true, response: "continued" })
		expect(runTurn).toHaveBeenCalled()
		expect(logger.finish).toHaveBeenCalledWith("done")
	})

	it("includes Clara identity and user context in the autonomy turn", async () => {
		const runTurn = vi.fn(() => Promise.resolve("identity-aware"))

		await runAutonomyTick({
			settings: fakeSettings(),
			identity: {
				soul: "Clara is warm, curious, and proactive.",
				user: "John prefers clean architecture over bandaids.",
			},
			now: 1500,
			isAgentBusy: () => false,
			runTurn,
			logger: null,
		})

		expect(runTurn).toHaveBeenCalledWith(
			expect.objectContaining({
				prompt: expect.stringContaining(
					llmString("identity.soul_header", { path: "" }).split("\n")[0],
				) as unknown,
			}),
		)
		expect(runTurn).toHaveBeenCalledWith(
			expect.objectContaining({
				prompt: expect.stringContaining("Clara is warm, curious, and proactive.") as unknown,
			}),
		)
		expect(runTurn).toHaveBeenCalledWith(
			expect.objectContaining({
				prompt: expect.stringContaining("John prefers clean architecture over bandaids.") as unknown,
			}),
		)
	})

	it("logs autonomy prompt and model turn events for auditability", async () => {
		const logger = fakeLogger()
		const runTurn = vi.fn(({ logFn }: AutonomyTurnInput) => {
			logFn?.("llm_response", undefined, "I will do nothing.")
			return Promise.resolve("I will do nothing.")
		})

		const result = await runAutonomyTick({
			settings: fakeSettings(),
			identity: { soul: "", user: "" },
			now: 1500,
			isAgentBusy: () => false,
			runTurn,
			logger,
		})

		expect(result).toEqual({ ran: true, response: "I will do nothing." })
		expect(logger.log).toHaveBeenCalledWith(
			expect.objectContaining({
				eventType: "user_prompt",
				stepId: "turn",
				stepLabel: "Autonomy",
				content: expect.any(String) as unknown,
			}),
		)
		expect(logger.log).toHaveBeenCalledWith(
			expect.objectContaining({
				eventType: "llm_response",
				stepId: "turn",
				stepLabel: "Autonomy",
				content: "I will do nothing.",
			}),
		)
		expect(logger.finish).toHaveBeenCalledWith("done")
	})

	it("lets foreground chat interrupt an active autonomy turn", async () => {
		const logger = fakeLogger()
		const signal = { current: null as AbortSignal | null }
		let markStarted: (() => void) | null = null
		const started = new Promise<void>((resolve) => {
			markStarted = resolve
		})
		const runTurn = vi.fn(({ signal: inputSignal }: AutonomyTurnInput) => {
			signal.current = inputSignal
			markStarted?.()
			return new Promise<string>((_, reject) => {
				inputSignal.addEventListener(
					"abort",
					() => {
						const err = new Error("aborted")
						err.name = "AbortError"
						reject(err)
					},
					{ once: true },
				)
			})
		})

		const tick = runAutonomyTick({
			settings: fakeSettings(),
			identity: { soul: "", user: "" },
			now: 1500,
			isAgentBusy: () => false,
			runTurn,
			logger,
		})
		await started

		expect(interruptAutonomy("User chat started")).toBe(true)
		await expect(tick).resolves.toEqual({ ran: true, response: null })
		expect(signal.current?.aborted).toBe(true)
		expect(logger.log).toHaveBeenCalledWith(
			expect.objectContaining({
				eventType: "step_cancelled",
				stepId: "turn",
				content: "User chat started",
			}),
		)
		expect(logger.finish).toHaveBeenCalledWith("cancelled")
	})

	it("treats an aborted autonomy turn as cancelled even if the turn resolves", async () => {
		const logger = fakeLogger()
		let markStarted: (() => void) | null = null
		const started = new Promise<void>((resolve) => {
			markStarted = resolve
		})
		const runTurn = vi.fn(({ signal }: AutonomyTurnInput) => {
			markStarted?.()
			return new Promise<string>((resolve) => {
				signal.addEventListener("abort", () => resolve("late response"), { once: true })
			})
		})

		const tick = runAutonomyTick({
			settings: fakeSettings(),
			identity: { soul: "", user: "" },
			now: 1500,
			isAgentBusy: () => false,
			runTurn,
			logger,
		})
		await started

		expect(interruptAutonomy("User chat started")).toBe(true)
		await expect(tick).resolves.toEqual({ ran: true, response: null })
		expect(logger.log).toHaveBeenCalledWith(
			expect.objectContaining({
				eventType: "step_cancelled",
				stepId: "turn",
				content: "User chat started",
			}),
		)
		expect(logger.finish).toHaveBeenCalledWith("cancelled")
	})

	it("does not let log finalization mask an autonomy turn failure", async () => {
		const consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined)
		const logger = fakeLogger()
		vi.mocked(logger.finish).mockRejectedValue(new Error("log filesystem failed"))

		await expect(
			runAutonomyTick({
				settings: fakeSettings(),
				identity: { soul: "", user: "" },
				now: 1500,
				isAgentBusy: () => false,
				runTurn: vi.fn(() => Promise.reject(new Error("model turn failed"))),
				logger,
			}),
		).rejects.toThrow("model turn failed")

		expect(logger.log).toHaveBeenCalledWith(
			expect.objectContaining({
				eventType: "step_error",
				stepId: "turn",
				content: "model turn failed",
			}),
		)
		expect(logger.finish).toHaveBeenCalledWith("error")
		consoleError.mockRestore()
	})
})
