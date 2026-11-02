import { beforeEach, describe, expect, it, vi } from "vitest"
import type { Settings } from "$lib/types/settings"
import type { ChatRun } from "../chat/run-state"

const mocks = vi.hoisted(() => ({
	appendChatMessage: vi.fn(),
	ensureAutonomySession: vi.fn(),
	loadChatMessages: vi.fn(),
	startPersistentChatRun: vi.fn(),
}))

vi.mock("./sessions", async (importOriginal) => {
	const actual = await importOriginal<typeof import("./sessions")>()
	return { ...actual, ensureAutonomySession: mocks.ensureAutonomySession }
})
vi.mock("../chat/sessions", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../chat/sessions")>()
	return {
		...actual,
		appendChatMessage: mocks.appendChatMessage,
		loadChatMessages: mocks.loadChatMessages,
	}
})
vi.mock("../chat/runner", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../chat/runner")>()
	return { ...actual, startPersistentChatRun: mocks.startPersistentChatRun }
})

const { createEventStore } = await import("../events/store")
const { runAutonomyTick } = await import("./service")
const { autonomySchedules } = await import("./schedule")
const originalSessions = await vi.importActual<typeof import("./sessions")>("./sessions")
const originalChat = await vi.importActual<typeof import("../chat/sessions")>("../chat/sessions")

const settings: Settings = {
	llmBaseUrl: "http://localhost:8080/v1",
	llmApiKey: "local",
	defaultModel: "model",
	mcpServers: [],
	contextSize: 0,
	workspace: "/tmp",
}

function fakeRun(sessionId: string, status: ChatRun["status"] = "done"): ChatRun {
	return {
		userId: "clara",
		id: "chat-run",
		sessionId,
		assistantMessageId: 1,
		assistantMessageCreatedAt: 1000,
		rootAssistantMessageId: 1,
		abort: new AbortController(),
		streamEvents: [],
		messageEventStart: 0,
		listeners: new Set(),
		phase: "preparing",
		status,
		createdAt: 1,
		updatedAt: 1,
		assistantContent: "no action",
		pendingMessageEvents: [],
		pendingMessageFlush: null,
		toolParts: [],
		steeringQueue: [],
		acceptingSteers: false,
	}
}

describe("scheduled autonomy chats", () => {
	beforeEach(() => {
		vi.clearAllMocks()
		mocks.ensureAutonomySession.mockImplementation(originalSessions.ensureAutonomySession)
		mocks.appendChatMessage.mockImplementation(originalChat.appendChatMessage)
		mocks.loadChatMessages.mockReturnValue([{ role: "user", content: "scheduled prompt" }])
		mocks.startPersistentChatRun.mockImplementation(({ sessionId }: { sessionId: string }) => ({
			run: fakeRun(sessionId),
			completion: Promise.resolve(),
		}))
	})

	it("submits every generic tick through the ordinary persistent chat starter", async () => {
		for (const now of [1500, 2500]) {
			await runAutonomyTick({ settings, now, isAgentBusy: () => false })
		}

		expect(mocks.ensureAutonomySession).toHaveBeenNthCalledWith(
			1,
			"generic",
			"clara",
			1500,
			expect.anything(),
			undefined,
			undefined,
		)
		expect(mocks.ensureAutonomySession).toHaveBeenNthCalledWith(
			2,
			"generic",
			"clara",
			2500,
			expect.anything(),
			expect.any(Number),
			undefined,
		)
		expect(mocks.appendChatMessage).toHaveBeenCalledTimes(2)
		expect(mocks.startPersistentChatRun).toHaveBeenCalledTimes(2)
		expect(mocks.startPersistentChatRun).toHaveBeenCalledWith(
			{
				messages: [{ role: "user", content: "scheduled prompt" }],
				sessionId: "system_autonomy_generic",
			},
			expect.any(String),
		)
	})

	it("uses a stable per-user session and the same normal chat starter", async () => {
		const events = createEventStore(":memory:")
		const now = new Date(2030, 0, 14, 12, 0, 0).getTime()
		await events.createItem({ title: "Project planning meeting", at: { year: 2030, month: 1, day: 14, hour: 15 } })

		await runAutonomyTick({
			kind: "user",
			userId: "user-2",
			settings,
			eventHandle: events,
			now,
			isAgentBusy: () => false,
		})

		expect(mocks.ensureAutonomySession).toHaveBeenCalledWith(
			"user",
			"user-2",
			now,
			expect.anything(),
			undefined,
			undefined,
		)
		expect(mocks.appendChatMessage).toHaveBeenCalledWith(
			"system_autonomy_user_user-2",
			"user",
			expect.stringContaining("Current user: user-2"),
		)
		expect(mocks.startPersistentChatRun).toHaveBeenCalledOnce()
	})

	it("does not report a cancelled scheduled chat as successful", async () => {
		mocks.startPersistentChatRun.mockImplementation(({ sessionId }: { sessionId: string }) => ({
			run: fakeRun(sessionId, "cancelled"),
			completion: Promise.resolve(),
		}))

		await expect(runAutonomyTick({ settings, now: 1500, isAgentBusy: () => false })).rejects.toThrow(
			"Scheduled chat ended with status 'cancelled'",
		)
	})

	it("starts the rest clock only after the ordinary chat completion resolves", async () => {
		vi.useFakeTimers()
		vi.setSystemTime(100000)
		let complete!: () => void
		const completion = new Promise<void>((resolve) => {
			complete = resolve
		})
		const scope = { kind: "generic" as const, userId: "clara" }
		mocks.startPersistentChatRun.mockImplementation(({ sessionId }: { sessionId: string }, runId: string) => {
			autonomySchedules.request(scope, runId, "rest", 30)
			return { run: fakeRun(sessionId), completion }
		})
		try {
			const pending = runAutonomyTick({ settings, now: 100000, isAgentBusy: () => false })
			await vi.waitFor(() => expect(mocks.startPersistentChatRun).toHaveBeenCalledOnce())
			expect(autonomySchedules.read(scope)?.nextWakeAt).toBeNull()
			vi.setSystemTime(160000)
			complete()
			await pending
			expect(autonomySchedules.read(scope)?.completedAt).toBe(160000)
			expect(autonomySchedules.read(scope)?.nextWakeAt).toBe(160000 + 2 * 60 * 60000)
		} finally {
			complete()
			vi.useRealTimers()
		}
	})
})
