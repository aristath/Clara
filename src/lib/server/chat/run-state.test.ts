import { beforeEach, describe, expect, it, vi } from "vitest"
import type { ActivityEnvelope, MessageContent } from "@clara/shared"
import type { ChatRun } from "./run-state"
import {
	createPersistentChatRun,
	drainSteeringQueue,
	emitRunCompact,
	emitRunSteer,
	emitRunText,
	emitRunToolPart,
	enqueueSteer,
	finishRun,
	getSteerableChatRun,
	persistAssistant,
	reanchorAssistantMessage,
	splitAssistantMessage,
	streamChatRun,
} from "./run-state"
import { subscribeActivity } from "../observability/activity"

const mocks = vi.hoisted(() => ({
	deleteMessage: vi.fn(),
	insertMessage: vi.fn(),
	insertStreamingMessage: vi.fn(),
	finalizeMessage: vi.fn(),
	insertRunRecord: vi.fn(),
	bumpSession: vi.fn(),
	appendRunEvent: vi.fn(),
	touchRunRecord: vi.fn(),
	updateRunRecord: vi.fn(),
	updateMessageContent: vi.fn(),
}))

vi.mock("../core/user-db", () => ({
	db: { transaction: (fn: () => unknown) => fn },
	stmts: {
		deleteMessage: { run: mocks.deleteMessage },
		insertMessage: { run: mocks.insertMessage },
		insertStreamingMessage: { run: mocks.insertStreamingMessage },
		finalizeMessage: { run: mocks.finalizeMessage },
		insertRunRecord: { run: mocks.insertRunRecord },
		bumpSession: { run: mocks.bumpSession },
		appendRunEvent: { run: mocks.appendRunEvent },
		touchRunRecord: { run: mocks.touchRunRecord },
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
		status: "done",
		createdAt: 0,
		updatedAt: 0,
		persistedAt: 0,
		persistedLength: 0,
		assistantContent: "hello world",
		toolParts: [],
		steeringQueue: [],
		acceptingSteers: true,
	}
}

describe("chat run streaming", () => {
	beforeEach(() => {
		vi.clearAllMocks()
		mocks.insertMessage.mockReturnValue({ lastInsertRowid: 99 })
		mocks.insertStreamingMessage.mockReturnValue({ lastInsertRowid: 99 })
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
		emitRunCompact(run, { snapshotId: 11, summaryMessageIds: [12] })
		emitRunText(run, "answer")

		expect(run.streamEvents[0]).toEqual({
			type: "context_snapshot_committed",
			snapshotId: 11,
			summaryMessageIds: [12],
		})
		await expect(streamChatRun(run, false).text()).resolves.toBe("answer")
		await expect(streamChatRun(run, true).text()).resolves.toContain('"type":"context_snapshot_committed"')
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
		emitRunToolPart(run, { type: "tool_call", id: "call-1", name: "search", args: '{"q":"one"}' })
		emitRunText(run, "Between")
		emitRunToolPart(run, { type: "tool_result", id: "call-1", name: "search", result: "one result" })
		emitRunText(run, "After")

		persistAssistant(run, "<think>plan</think>BeforeBetweenAfter")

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
		emitRunToolPart(run, { type: "tool_call", id: "call-1", name: "search", args: "one" })
		emitRunToolPart(run, { type: "tool_result", id: "call-1", name: "search", result: "one" })
		emitRunToolPart(run, { type: "tool_call", id: "call-2", name: "search", args: "two" })
		emitRunToolPart(run, { type: "tool_result", id: "call-2", name: "search", result: "two" })
		persistAssistant(run, "")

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
		emitRunToolPart(run, { type: "tool_call", id: "call-1", name: "search", args: { q: "one" } })
		emitRunToolPart(run, { type: "tool_result", id: "call-1", name: "search", result: "answer" })
		emitRunText(run, "After")
		run.status = "done"

		const body = await streamChatRun(run, false).text()

		expect(body).toMatch(/Before.*Tool call: `search`.*Tool result: `search`.*After/s)
	})
})

describe("chat run steering", () => {
	beforeEach(() => {
		vi.clearAllMocks()
		mocks.insertMessage.mockReturnValue({ lastInsertRowid: 99 })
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
		const run = createPersistentChatRun("session-1")

		expect(getSteerableChatRun("session-1")).toBe(run)

		run.acceptingSteers = false

		expect(getSteerableChatRun("session-1")).toBeNull()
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
		expect(run.persistedLength).toBe(0)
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
		expect(run.persistedAt).toBe(2_000)
		expect(mocks.insertMessage).not.toHaveBeenCalled()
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
