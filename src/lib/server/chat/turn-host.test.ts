import type OpenAI from "openai"
import { beforeEach, expect, it, vi } from "vitest"
import type { ChatRun } from "./run-state"
import { assistantTurnHost, publishTurnEvent } from "./turn-host"
const mocks = vi.hoisted(() => ({
	save: vi.fn(),
	activity: vi.fn(),
	usage: vi.fn(),
	text: vi.fn(),
	begin: vi.fn(() => 0),
	retry: vi.fn(),
}))
vi.mock("./context-snapshot", () => ({ saveContextSnapshot: mocks.save }))
vi.mock("./run-state", () => ({
	emitChatActivity: mocks.activity,
	emitRunContextUsage: mocks.usage,
	emitRunText: mocks.text,
	beginRunAttempt: mocks.begin,
	retryRunAttempt: mocks.retry,
}))
beforeEach(() => vi.clearAllMocks())
function fakeRun(sessionId = ""): ChatRun {
	return {
		userId: "user-1",
		id: "run-1",
		sessionId,
		assistantMessageId: sessionId ? 1 : 0,
		assistantMessageCreatedAt: 1000,
		rootAssistantMessageId: sessionId ? 1 : 0,
		abort: new AbortController(),
		streamEvents: [],
		messageEventStart: 0,
		version: 1,
		directory: "",
		phase: "preparing",
		status: "running",
		createdAt: 1000,
		updatedAt: 1000,
		assistantContent: "",
		pendingMessageEvents: [],
		toolParts: [],
		steeringQueue: [],
		acceptingSteers: true,
	}
}

it("publishes ordered native activity, prose and usage through the existing run owner", async () => {
	const run = fakeRun()
	await publishTurnEvent(run, { kind: "activity", name: "llm.first_token", data: { requestIndex: 1 } })
	await publishTurnEvent(run, { kind: "text", text: "hello" })
	await publishTurnEvent(run, {
		kind: "usage",
		usage: { model: "fixture", requestIndex: 1, totalTokens: 19, promptTokens: 17, completionTokens: 2 },
	})
	expect(mocks.activity).toHaveBeenCalledWith(run, "llm.first_token", { requestIndex: 1 })
	expect(mocks.text).toHaveBeenCalledWith(run, "hello")
	expect(mocks.usage).toHaveBeenCalledWith(run, {
		model: "fixture",
		requestIndex: 1,
		totalTokens: 19,
		promptTokens: 17,
		completionTokens: 2,
	})
	expect(mocks.activity.mock.invocationCallOrder[0]).toBeLessThan(mocks.text.mock.invocationCallOrder[0])
	expect(mocks.text.mock.invocationCallOrder[0]).toBeLessThan(mocks.usage.mock.invocationCallOrder[0])
})
it("saves only the actually sent request and retains profile and source metadata", async () => {
	const run = fakeRun("chat")
	const template = { kind: "default" as const, path: "fixture", sha256: "fixture" }
	const host = await assistantTurnHost({ run, signal: run.abort.signal, requestIndex: 3, template })
	const request: OpenAI.Chat.ChatCompletionCreateParamsStreaming = {
		model: "configured",
		stream: true,
		messages: [{ role: "system", content: "Normalized instructions and runtime additions" }],
	}
	host.options.onRequest(request, true)
	expect(mocks.save).not.toHaveBeenCalled()
	host.options.onRequest(request)
	expect(mocks.save).toHaveBeenCalledExactlyOnceWith(
		expect.stringMatching(/users\/user-1\/chats$/),
		"chat",
		expect.objectContaining({ source: "sent", runId: "run-1", requestIndex: 3, template, request }),
	)
})
it("keeps retry admission and rollback with the live run owner", async () => {
	const run = fakeRun()
	const host = await assistantTurnHost({ run, signal: run.abort.signal, requestIndex: 1 })
	expect(mocks.begin).toHaveBeenCalledExactlyOnceWith(run)
	await host.options.onLoopDetected()
	expect(mocks.retry).toHaveBeenCalledWith(run, 0, 1)
	run.steeringQueue.push({
		messageId: 2,
		createdAt: 1000,
		content: { version: 1, parts: [{ type: "text", text: "New input" }] },
	})
	expect(host.options.onRequest({ model: "configured", stream: true, messages: [] }, true)).toEqual({
		superseded: true,
	})
	expect(await host.options.onLoopDetected()).toEqual({ superseded: true })
	expect(mocks.save).not.toHaveBeenCalled()
})
it("propagates a failed rollback instead of reporting it saved", async () => {
	const run = fakeRun()
	const host = await assistantTurnHost({ run, signal: run.abort.signal, requestIndex: 1 })
	mocks.retry.mockImplementationOnce(() => {
		throw new Error("disk write failed")
	})
	await expect(host.options.onLoopDetected()).rejects.toThrow("disk write failed")
	expect(mocks.save).not.toHaveBeenCalled()
})
it("allows foreground subconscious inference alongside other work and releases its own activity", async () => {
	const { trackSubconciousInference, subconciousActive } = await import("../integrations/subconcious-activity")
	const outer = trackSubconciousInference()
	const run = fakeRun()
	const host = await assistantTurnHost({ run, signal: run.abort.signal, requestIndex: 1, subconsciousModel: true })
	try {
		outer()
		expect(subconciousActive()).toBe(true)
	} finally {
		outer()
		host.release?.()
	}
	expect(subconciousActive()).toBe(false)
	const cancelled = fakeRun()
	cancelled.abort.abort(new Error("Cancelled"))
	await expect(
		assistantTurnHost({
			run: cancelled,
			signal: cancelled.abort.signal,
			requestIndex: 1,
			subconsciousModel: true,
		}),
	).rejects.toThrow("Cancelled")
	expect(subconciousActive()).toBe(false)
})
