import { beforeEach, describe, expect, it, vi } from "vitest"
import type { ActivityEnvelope, MessageContent } from "@clara/shared"
import type { ChatRun } from "./run-state"
import {
	createPersistentChatRun,
	createEphemeralChatRun,
	drainSteeringQueue,
	emitRunCompact,
	emitRunContextUsage,
	emitRunError,
	emitRunSteer,
	emitRunText,
	emitRunParts,
	enqueueSteer,
	finishRun,
	getSteerableChatRun,
	reanchorAssistantMessage,
	splitAssistantMessage,
	streamChatRun,
	subscribeChatRun,
} from "./run-state"
import { subscribeActivity } from "../observability/activity"

const mocks = vi.hoisted(() => ({
	transactionDepth: 0,
	deleteMessage: vi.fn(),
	insertMessage: vi.fn(),
	insertStreamingMessage: vi.fn(),
	finalizeMessage: vi.fn(),
	insertRunRecord: vi.fn(),
	bumpSession: vi.fn(),
	updateRunRecord: vi.fn(),
	updateMessageContent: vi.fn(),
}))

vi.mock("../core/user-db", () => ({
	db: {
		transaction: (fn: () => unknown) => () => {
			mocks.transactionDepth++
			try {
				return fn()
			} finally {
				mocks.transactionDepth--
			}
		},
	},
	stmts: {
		deleteMessage: { run: mocks.deleteMessage },
		insertMessage: { run: mocks.insertMessage },
		insertStreamingMessage: { run: mocks.insertStreamingMessage },
		finalizeMessage: { run: mocks.finalizeMessage },
		insertRunRecord: { run: mocks.insertRunRecord },
		bumpSession: { run: mocks.bumpSession },
		updateRunRecord: { run: mocks.updateRunRecord },
		updateMessageContent: { run: mocks.updateMessageContent },
	},
}))

function fakeRun(): ChatRun {
	return {
		id: "run-1",
		sessionId: "session-1",
		assistantMessageId: 42,
		rootAssistantMessageId: 42,
		abort: new AbortController(),
		streamEvents: [
			{ type: "text", text: "hello" },
			{ type: "context", usage: { model: "qwen", requestIndex: 1, totalTokens: 123 } },
			{ type: "text", text: " world" },
		],
		messageEventStart: 0,
		listeners: new Set(),
		phase: "preparing",
		status: "done",
		createdAt: 0,
		updatedAt: 0,
		assistantContent: "hello world",
		pendingMessageEvents: [],
		pendingMessageFlush: null,
		toolParts: [],
		steeringQueue: [],
		acceptingSteers: true,
	}
}

function resetMocks(): void {
	for (const mock of Object.values(mocks)) {
		if (typeof mock === "function" && "mockReset" in mock) mock.mockReset()
	}
	mocks.transactionDepth = 0
}

describe("chat run streaming", () => {
	beforeEach(() => {
		resetMocks()
		mocks.insertMessage.mockReturnValue({ lastInsertRowid: 99 })
		mocks.insertStreamingMessage.mockReturnValue({ lastInsertRowid: 99 })
	})

	it("replays typed committed events from a cursor and detaches on completion or cancellation", () => {
		const run = fakeRun()
		run.status = "running"
		const listener = vi.fn()
		const unsubscribe = subscribeChatRun(run, listener, 1)
		expect(listener.mock.calls).toEqual([[run.streamEvents[2], 2]])
		expect(run.listeners.size).toBe(1)
		emitRunParts(run, [{ type: "tool_result", id: "call", name: "search", result: "ok" }])
		expect(listener).toHaveBeenLastCalledWith(run.streamEvents[3], 3)
		finishRun(run, "done")
		expect(listener).toHaveBeenLastCalledWith(null, undefined)
		expect(run.listeners.size).toBe(0)
		unsubscribe()
		const active = fakeRun()
		active.status = "running"
		const cancel = subscribeChatRun(active, vi.fn())
		cancel()
		expect(active.listeners.size).toBe(0)
	})

	it("replays a completed run and reports completion without leaving a listener", () => {
		const run = fakeRun()
		const listener = vi.fn()
		subscribeChatRun(run, listener)
		expect(listener).toHaveBeenCalledTimes(4)
		expect(listener).toHaveBeenLastCalledWith(null, undefined)
		expect(run.listeners.size).toBe(0)
	})

	it("persists tool results and images together before broadcasting, keeps them on cancellation and replay", async () => {
		const run = fakeRun()
		run.status = "running"
		run.streamEvents = []
		run.assistantContent = ""
		const result = { type: "tool_result" as const, id: "call-1", name: "generate_image", result: "Generated." }
		const image = { type: "image" as const, assetId: "asset-1", filename: "picture.png", mimeType: "image/png" }
		const listener = vi.fn(() => {
			expect(
				(JSON.parse(mocks.updateMessageContent.mock.calls.at(-1)![0] as string) as MessageContent).parts,
			).toMatchObject([result, image])
		})
		run.listeners.add(listener)
		emitRunParts(run, [result, image])
		expect(mocks.updateMessageContent).toHaveBeenCalledOnce()
		expect(listener).toHaveBeenCalledTimes(2)
		run.listeners.delete(listener)
		finishRun(run, "cancelled")
		expect(
			(JSON.parse(mocks.updateMessageContent.mock.calls.at(-1)![0] as string) as MessageContent).parts,
		).toMatchObject([result, image])
		const replay = await streamChatRun(run, true, 0).text()
		expect(JSON.parse(replay)).toEqual({ ...image, eventIndex: 1 })
	})

	it("does not broadcast attachments when their message cannot be persisted", () => {
		const run = fakeRun()
		run.status = "running"
		run.streamEvents = []
		run.assistantContent = ""
		const listener = vi.fn()
		run.listeners.add(listener)
		mocks.updateMessageContent.mockImplementationOnce(() => {
			throw new Error("database unavailable")
		})
		expect(() =>
			emitRunParts(run, [{ type: "image", assetId: "asset-1", filename: "picture.png", mimeType: "image/png" }]),
		).toThrow("database unavailable")
		expect(listener).not.toHaveBeenCalled()
		expect(run.streamEvents).toEqual([])
		finishRun(run, "cancelled")
		expect(run.streamEvents).toHaveLength(1)
	})

	it("streams structured events only when requested", async () => {
		const response = streamChatRun(fakeRun(), true)

		await expect(response.text()).resolves.toContain('{"type":"context"')
		expect(response.headers.get("content-type")).toContain("application/x-ndjson")
	})

	it("falls back to legacy text streams for stale clients", async () => {
		const response = streamChatRun(fakeRun(), false)
		const body = await response.text()

		expect(body).toContain("hello")
		expect(body).toContain(" world")
		expect(body).toContain("\n__CONTEXT__:")
		expect(body).not.toContain('{"type":"text"')
		expect(response.headers.get("content-type")).toContain("text/plain")
	})

	it("announces committed context snapshots only to structured clients", async () => {
		const run = fakeRun()
		run.streamEvents = []
		emitRunText(run, "answer")
		emitRunCompact(run, { snapshotId: 11, summaryMessageIds: [12] })

		expect(run.streamEvents[1]).toEqual({
			type: "context_snapshot_committed",
			snapshotId: 11,
			summaryMessageIds: [12],
		})
		await expect(streamChatRun(run, false).text()).resolves.toBe("answer")
		await expect(streamChatRun(run, true).text()).resolves.toContain('"type":"context_snapshot_committed"')
	})

	it("keeps non-content stream metadata in memory only", () => {
		const run = fakeRun()
		run.streamEvents = []

		emitRunContextUsage(run, { model: "model", requestIndex: 1, totalTokens: 12 })
		emitRunError(run, "stopped")

		expect(run.streamEvents).toEqual([
			{ type: "context", usage: { model: "model", requestIndex: 1, totalTokens: 12 } },
			{ type: "error", error: "stopped" },
		])
		expect(mocks.updateMessageContent).not.toHaveBeenCalled()
	})

	it("records and finishes an ephemeral run without a message row", () => {
		const run = createEphemeralChatRun()
		const toolPart = { type: "tool_call" as const, id: "call-1", name: "search", args: { q: "one" } }

		emitRunText(run, "answer")
		emitRunParts(run, [toolPart])

		finishRun(run, "done")

		expect(run.sessionId).toBe("")
		expect(run.assistantMessageId).toBe(0)
		expect(mocks.insertRunRecord).toHaveBeenCalledOnce()
		expect(mocks.updateRunRecord).toHaveBeenCalledOnce()
		expect(mocks.insertStreamingMessage).not.toHaveBeenCalled()
		expect(mocks.updateMessageContent).not.toHaveBeenCalled()
		expect(run.streamEvents).toEqual([{ type: "text", text: "answer" }, toolPart])
	})

	it("persists message content before broadcasting it without writing a duplicate event log", () => {
		const run = fakeRun()
		run.status = "running"
		run.streamEvents = []
		run.assistantContent = ""
		const listener = vi.fn(() => expect(mocks.updateMessageContent).toHaveBeenCalledTimes(1))
		run.listeners.add(listener)

		const durable = "x".repeat(512)
		emitRunText(run, durable)

		expect(listener).toHaveBeenCalledOnce()
		expect(run.assistantContent).toBe(durable)
		expect(JSON.parse(mocks.updateMessageContent.mock.calls[0][0] as string)).toMatchObject({
			parts: [{ type: "text", text: durable }],
		})
		expect(mocks.bumpSession).not.toHaveBeenCalled()
	})

	it("does not expose text that failed to persist", () => {
		const run = fakeRun()
		run.status = "running"
		run.streamEvents = []
		run.assistantContent = ""
		const listener = vi.fn()
		run.listeners.add(listener)
		mocks.updateMessageContent.mockImplementationOnce(() => {
			throw new Error("database unavailable")
		})

		expect(() => emitRunText(run, "x".repeat(512))).toThrow("database unavailable")

		expect(run.streamEvents).toEqual([])
		expect(run.assistantContent).toBe("")
		expect(listener).not.toHaveBeenCalled()
	})

	it("coalesces small text chunks before persisting and broadcasting them", () => {
		vi.useFakeTimers()
		try {
			const run = fakeRun()
			run.status = "running"
			run.streamEvents = []
			run.assistantContent = ""
			const listener = vi.fn()
			run.listeners.add(listener)

			emitRunText(run, "hello")
			emitRunText(run, " world")

			expect(mocks.updateMessageContent).not.toHaveBeenCalled()
			expect(listener).not.toHaveBeenCalled()

			vi.runAllTimers()

			expect(mocks.updateMessageContent).toHaveBeenCalledOnce()
			expect(run.assistantContent).toBe("hello world")
			expect(run.streamEvents).toEqual([{ type: "text", text: "hello world" }])
			expect(listener).toHaveBeenCalledWith({ type: "text", text: "hello world" }, 0)
		} finally {
			vi.useRealTimers()
		}
	})

	it("ignores empty provider chunks", () => {
		const run = fakeRun()
		run.status = "running"
		run.streamEvents = []
		run.assistantContent = ""

		emitRunText(run, "")

		expect(run.pendingMessageEvents).toEqual([])
		expect(run.pendingMessageFlush).toBeNull()
		expect(mocks.updateMessageContent).not.toHaveBeenCalled()
	})

	it("retries a timed flush at the next stream boundary without exposing the failed batch", () => {
		vi.useFakeTimers()
		try {
			const run = fakeRun()
			run.status = "running"
			run.streamEvents = []
			run.assistantContent = ""
			const listener = vi.fn()
			run.listeners.add(listener)
			mocks.updateMessageContent.mockImplementationOnce(() => {
				throw new Error("database unavailable")
			})

			emitRunText(run, "pending")
			vi.runAllTimers()

			expect(run.streamEvents).toEqual([])
			expect(listener).not.toHaveBeenCalled()

			emitRunContextUsage(run, { model: "model", requestIndex: 1, totalTokens: 12 })

			expect(run.assistantContent).toBe("pending")
			expect(run.streamEvents).toEqual([
				{ type: "text", text: "pending" },
				{ type: "context", usage: { model: "model", requestIndex: 1, totalTokens: 12 } },
			])
		} finally {
			vi.useRealTimers()
		}
	})

	it("reflects a whole persisted batch in memory before notifying listeners", () => {
		const run = fakeRun()
		run.status = "running"
		run.streamEvents = []
		run.assistantContent = ""
		const part = { type: "tool_call" as const, id: "call-1", name: "search", args: { q: "one" } }
		const listener = vi.fn(() => expect(run.toolParts).toEqual([part]))
		run.listeners.add(listener)

		emitRunText(run, "before")
		emitRunParts(run, [part])

		expect(listener).toHaveBeenCalledTimes(2)
	})

	it("keeps failed tool output pending for the terminal retry without replaying it early", () => {
		const run = fakeRun()
		run.status = "running"
		run.streamEvents = []
		run.assistantContent = ""
		run.toolParts = []
		const part = { type: "tool_result" as const, id: "call-1", name: "search", result: "answer" }
		const listener = vi.fn()
		run.listeners.add(listener)
		mocks.updateMessageContent.mockImplementationOnce(() => {
			throw new Error("database unavailable")
		})

		expect(() => emitRunParts(run, [part])).toThrow("database unavailable")
		expect(run.streamEvents).toEqual([])
		expect(run.toolParts).toEqual([])
		expect(listener).not.toHaveBeenCalled()

		finishRun(run, "error", "database unavailable")

		expect(run.streamEvents).toEqual([part])
		expect(run.toolParts).toEqual([part])
		expect(listener).toHaveBeenCalledWith(part, 0)
	})

	it("exposes both the current and the root assistant row in stream headers", () => {
		const run = fakeRun()
		run.assistantMessageId = 10
		run.rootAssistantMessageId = 5

		const response = streamChatRun(run, true)

		expect(response.headers.get("X-Assistant-Message-Id")).toBe("10")
		expect(response.headers.get("X-Chat-Original-Assistant-Message-Id")).toBe("5")
	})

	it("indexes structured events and resumes strictly after the supplied cursor", async () => {
		const run = fakeRun()
		const body = await streamChatRun(run, true, 0).text()
		const events = body
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line) as { eventIndex: number; type: string })

		expect(events[0]?.eventIndex).toBe(1)
		expect(events.every((event, index) => event.eventIndex === index + 1)).toBe(true)
	})

	it("skips steer events in the legacy stream instead of emitting an error sentinel", async () => {
		const run = fakeRun()
		run.streamEvents.push({ type: "steer", deliveredIds: [7], assistantMessageId: 99 })

		const response = streamChatRun(run, false)
		const body = await response.text()

		expect(body).toContain("hello")
		expect(body).not.toContain("__ERROR__")
		expect(body).not.toContain('"type":"steer"')
	})

	it("persists prose and structured tools in their chronological order", () => {
		const run = fakeRun()
		run.streamEvents = []
		emitRunText(run, "<think>plan</think>Before")
		emitRunParts(run, [{ type: "tool_call", id: "call-1", name: "search", args: '{"q":"one"}' }])
		emitRunText(run, "Between")
		emitRunParts(run, [{ type: "tool_result", id: "call-1", name: "search", result: "one result" }])
		emitRunText(run, "After")

		finishRun(run, "done")

		const stored = JSON.parse(mocks.updateMessageContent.mock.calls.at(-1)?.[0] as string) as MessageContent
		expect(stored.parts).toEqual([
			{ type: "text", text: "<think>plan</think>Before" },
			{ type: "tool_call", id: "call-1", name: "search", args: '{"q":"one"}' },
			{ type: "text", text: "Between" },
			{ type: "tool_result", id: "call-1", name: "search", result: "one result" },
			{ type: "text", text: "After" },
		])
	})

	it("persists repeated tool names by event position rather than reconstructing from labels", () => {
		const run = fakeRun()
		run.streamEvents = []
		emitRunParts(run, [{ type: "tool_call", id: "call-1", name: "search", args: "one" }])
		emitRunParts(run, [{ type: "tool_result", id: "call-1", name: "search", result: "one" }])
		emitRunParts(run, [{ type: "tool_call", id: "call-2", name: "search", args: "two" }])
		emitRunParts(run, [{ type: "tool_result", id: "call-2", name: "search", result: "two" }])
		finishRun(run, "done")

		const stored = JSON.parse(mocks.updateMessageContent.mock.calls.at(-1)?.[0] as string) as MessageContent
		expect(
			stored.parts.map((part) =>
				part.type === "tool_call" || part.type === "tool_result" ? `${part.type}:${part.name}` : part.type,
			),
		).toEqual(["tool_call:search", "tool_result:search", "tool_call:search", "tool_result:search"])
	})

	it("renders structured tool events chronologically for legacy stream clients", async () => {
		const run = fakeRun()
		run.streamEvents = []
		emitRunText(run, "Before")
		emitRunParts(run, [{ type: "tool_call", id: "call-1", name: "search", args: { q: "one" } }])
		emitRunParts(run, [{ type: "tool_result", id: "call-1", name: "search", result: "answer" }])
		emitRunText(run, "After")
		finishRun(run, "done")

		const body = await streamChatRun(run, false).text()

		expect(body).toMatch(/Before.*Tool call: `search`.*Tool result: `search`.*After/s)
	})
})

describe("chat run steering", () => {
	beforeEach(() => {
		resetMocks()
		mocks.insertMessage.mockReturnValue({ lastInsertRowid: 99 })
		mocks.insertStreamingMessage.mockReturnValue({ lastInsertRowid: 99 })
	})

	it("queues and drains steer messages in order", () => {
		const run = fakeRun()

		expect(drainSteeringQueue(run)).toEqual([])
		enqueueSteer(run, { messageId: 7, content: { version: 1, parts: [{ type: "text", text: "first" }] } })
		enqueueSteer(run, { messageId: 8, content: { version: 1, parts: [{ type: "text", text: "second" }] } })

		const drained = drainSteeringQueue(run)

		expect(drained.map((message) => message.messageId)).toEqual([7, 8])
		expect(run.steeringQueue).toEqual([])
		expect(drainSteeringQueue(run)).toEqual([])
	})

	it("only returns a steerable run while the run accepts steers", () => {
		mocks.insertRunRecord.mockImplementation(() => expect(mocks.transactionDepth).toBe(1))
		const run = createPersistentChatRun("session-1")

		expect(getSteerableChatRun("session-1")).toBe(run)

		run.acceptingSteers = false

		expect(getSteerableChatRun("session-1")).toBeNull()
	})

	it("commits message content and terminal run state in one transaction", () => {
		const run = fakeRun()
		run.status = "running"
		run.streamEvents = []
		run.assistantContent = ""
		emitRunText(run, "complete answer")
		for (const operation of [mocks.updateMessageContent, mocks.finalizeMessage, mocks.updateRunRecord]) {
			operation.mockImplementation(() => expect(mocks.transactionDepth).toBe(1))
		}

		finishRun(run, "done")

		expect(mocks.updateMessageContent).toHaveBeenCalledOnce()
		expect(mocks.finalizeMessage).toHaveBeenCalledWith(expect.any(Number), run.assistantMessageId)
		expect(mocks.updateRunRecord).toHaveBeenCalledWith("done", null, null, expect.any(Number), run.id)
		expect(run.assistantContent).toBe("complete answer")
	})

	it("commits pending content and a steer split in one transaction", () => {
		const run = fakeRun()
		run.status = "running"
		run.streamEvents = []
		run.assistantContent = ""
		emitRunText(run, "before steer")
		for (const operation of [mocks.updateMessageContent, mocks.finalizeMessage, mocks.insertStreamingMessage]) {
			operation.mockImplementation(() => {
				expect(mocks.transactionDepth).toBe(1)
				return operation === mocks.insertStreamingMessage ? { lastInsertRowid: 99 } : undefined
			})
		}

		splitAssistantMessage(run)

		expect(run.streamEvents).toEqual([{ type: "text", text: "before steer" }])
		expect(run.assistantContent).toBe("")
		expect(run.assistantMessageId).toBe(99)
	})

	it("does not mark the in-memory run finished when its transaction fails", () => {
		const run = fakeRun()
		run.status = "running"
		run.acceptingSteers = true
		mocks.updateRunRecord.mockImplementationOnce(() => {
			throw new Error("database unavailable")
		})

		expect(() => finishRun(run, "done")).toThrow("database unavailable")

		expect(run.status).toBe("running")
		expect(run.acceptingSteers).toBe(true)
		expect(run.error).toBeUndefined()
	})

	it("deletes an untouched root placeholder when its run finishes", () => {
		const run = fakeRun()
		run.status = "running"
		run.streamEvents = []
		run.assistantContent = ""

		finishRun(run, "cancelled")

		expect(mocks.deleteMessage).toHaveBeenCalledWith(run.assistantMessageId)
		expect(mocks.finalizeMessage).not.toHaveBeenCalled()
	})

	it("emits a steer stream event carrying the fresh assistant row id", () => {
		const run = fakeRun()

		emitRunSteer(run, [7, 8], 99)

		expect(run.streamEvents.at(-1)).toEqual({ type: "steer", deliveredIds: [7, 8], assistantMessageId: 99 })
	})

	it("splits the assistant message onto a fresh row, keeping prior content", () => {
		const run = fakeRun()
		run.assistantContent = "pre-steer text"
		run.toolParts = [{ type: "tool_call", id: "t1", name: "read_file", args: "{}" }]

		const newId = splitAssistantMessage(run)

		expect(newId).toBe(99)
		expect(run.assistantMessageId).toBe(99)
		expect(run.rootAssistantMessageId).toBe(42)
		expect(run.assistantContent).toBe("")
		expect(run.toolParts).toEqual([])
		expect(run.messageEventStart).toBe(run.streamEvents.length)
		expect(mocks.deleteMessage).not.toHaveBeenCalled()
		expect(mocks.finalizeMessage).toHaveBeenCalledWith(expect.any(Number), 42)
		expect(mocks.insertStreamingMessage).toHaveBeenCalledWith(
			"session-1",
			"assistant",
			expect.any(String),
			expect.any(Number),
		)
		expect(mocks.bumpSession).toHaveBeenCalledTimes(1)
	})

	it("deletes the current row when splitting an untouched assistant message", () => {
		const run = fakeRun()
		run.assistantContent = ""
		run.toolParts = []

		const newId = splitAssistantMessage(run)

		expect(newId).toBe(99)
		expect(mocks.deleteMessage).toHaveBeenCalledWith(42)
		expect(mocks.insertStreamingMessage).toHaveBeenCalledTimes(1)
	})

	it("refuses to split an ephemeral run", () => {
		const run = fakeRun()
		run.sessionId = ""

		expect(() => splitAssistantMessage(run)).toThrow()
		expect(mocks.insertMessage).not.toHaveBeenCalled()
	})

	it("adopts an assistant row created by the compaction transaction", () => {
		const run = fakeRun()
		run.toolParts = [{ type: "tool_call", id: "t1", name: "read_file", args: "{}" }]

		expect(reanchorAssistantMessage(run, 123, 2_000)).toBe(123)
		expect(run.assistantMessageId).toBe(123)
		expect(run.assistantContent).toBe("")
		expect(run.toolParts).toEqual([])
		expect(run.messageEventStart).toBe(run.streamEvents.length)
		expect(run.updatedAt).toBe(2_000)
		expect(mocks.insertMessage).not.toHaveBeenCalled()
	})

	it("refuses to reanchor while message content is still pending", () => {
		const run = fakeRun()
		run.pendingMessageEvents = [{ type: "text", text: "not durable yet" }]

		expect(() => reanchorAssistantMessage(run, 99)).toThrow("pending assistant content")
		expect(run.assistantMessageId).toBe(42)
	})

	it("reports deferred steers when a run finishes with a non-empty queue", () => {
		const run = fakeRun()
		run.status = "running"
		enqueueSteer(run, { messageId: 7, content: { version: 1, parts: [{ type: "text", text: "too late" }] } })

		const seen: ActivityEnvelope[] = []
		const unsubscribe = subscribeActivity((envelope) => seen.push(envelope))
		finishRun(run, "done")
		unsubscribe()

		expect(run.status).toBe("done")
		expect(mocks.finalizeMessage).toHaveBeenCalledWith(expect.any(Number), run.assistantMessageId)
		expect(seen.some((envelope) => envelope.type === "chat.steer.deferred" && envelope.event.count === 1)).toBe(
			true,
		)
	})
})
