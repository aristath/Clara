import { beforeEach, afterEach, expect, it, vi } from "vitest"
import { textContent } from "@clara/shared"
import { chatStore } from "./file-store"
import { fixtureSession } from "./file-test-support"
import { runWithUserContext } from "../core/users"
import { getChatRunRecord } from "../observability/chat-run-history"
import {
	createPersistentChatRun,
	createEphemeralChatRun,
	emitRunText,
	emitRunParts,
	finishRun,
	subscribeChatRun,
	enqueueSteer,
	drainSteeringQueue,
	splitAssistantMessage,
	getChatRun,
	getSteerableChatRun,
	type ChatRun,
} from "./run-state"

let run: ChatRun | undefined
beforeEach(() => {
	run = undefined
	for (const chat of chatStore().list()) chatStore().delete(chat.metadata.id)
	fixtureSession(chatStore(), "chat")
})
afterEach(() => {
	if (run?.status === "running") finishRun(run, "cancelled")
	vi.useRealTimers()
	vi.restoreAllMocks()
})
it("commits tool results and attachments before broadcasting and retains them on cancellation", () => {
	run = createPersistentChatRun("chat")
	const result = { type: "tool_result" as const, id: "call", name: "generate_image", result: "Complete output" }
	const image = { type: "image" as const, assetId: "asset", filename: "panel.png", mimeType: "image/png" }
	const listener = vi.fn((event) => {
		if (!event) return
		expect(chatStore().messages("chat", { includeStreaming: true })[0].content.parts).toEqual([result, image])
	})
	subscribeChatRun(run, listener)
	emitRunParts(run, [result, image])
	finishRun(run, "cancelled")
	expect(chatStore().messages("chat")[0].content.parts).toEqual([result, image])
	expect(getChatRunRecord(run.id)?.status).toBe("cancelled")
	expect(listener).toHaveBeenLastCalledWith(null, undefined)
})
it("batches text until a timer or lifecycle boundary, then replays exactly committed events", () => {
	vi.useFakeTimers()
	run = createPersistentChatRun("chat")
	emitRunText(run, "one")
	emitRunText(run, "two")
	expect(run.streamEvents).toEqual([])
	vi.advanceTimersByTime(60)
	expect(chatStore().messages("chat", { includeStreaming: true })[0].content.parts).toEqual([
		{ type: "text", text: "onetwo" },
	])
	const listener = vi.fn()
	subscribeChatRun(run, listener, -1)
	expect(listener).toHaveBeenCalledWith({ type: "text", text: "onetwo" }, 0)
	emitRunText(run, "three")
	finishRun(run, "done")
	expect(chatStore().messages("chat")[0].content.parts).toEqual([{ type: "text", text: "onetwothree" }])
	expect(run.listeners.size).toBe(0)
})
it("does not publish an event when its file write fails, and retries pending text", () => {
	run = createPersistentChatRun("chat")
	const update = vi.spyOn(chatStore(), "updateMessage").mockImplementationOnce(() => {
		throw new Error("disk write failed")
	})
	const listener = vi.fn()
	subscribeChatRun(run, listener)
	expect(() => emitRunParts(run!, [{ type: "tool_result", id: "c", name: "inspect", result: "Saved" }])).toThrow(
		/disk/,
	)
	expect(listener).not.toHaveBeenCalled()
	expect(run.streamEvents).toEqual([])
	update.mockRestore()
	emitRunText(run, "retained text")
	finishRun(run, "done")
	expect(chatStore().messages("chat")[0].content.parts).toEqual([
		{ type: "tool_result", id: "c", name: "inspect", result: "Saved" },
		{ type: "text", text: "retained text" },
	])
})
it("removes an empty assistant placeholder while recording the terminal error", () => {
	run = createPersistentChatRun("chat")
	finishRun(run, "error", "Provider unavailable")
	expect(chatStore().messages("chat", { includeStreaming: true })).toEqual([])
	expect(getChatRunRecord(run.id)).toMatchObject({ status: "error", error: "Provider unavailable" })
})
it("splits assistant chronology around an incoming steer without losing the earlier response", () => {
	vi.useFakeTimers()
	vi.setSystemTime(new Date("2026-10-30T04:15:00.000Z"))
	run = createPersistentChatRun("chat")
	expect(run.assistantMessageCreatedAt).toBe(Date.parse("2026-10-30T04:15:00.000Z"))
	emitRunText(run, "first response")
	vi.advanceTimersByTime(60000)
	const incoming = chatStore().appendMessage("chat", "user", textContent("new direction"))!
	enqueueSteer(run, { messageId: incoming.id, createdAt: incoming.created_at, content: incoming.content })
	expect(drainSteeringQueue(run)).toEqual([
		{ messageId: incoming.id, createdAt: incoming.created_at, content: incoming.content },
	])
	const next = splitAssistantMessage(run)
	expect(run.assistantMessageCreatedAt).toBe(Date.parse("2026-10-30T04:16:00.000Z"))
	expect(
		chatStore()
			.messages("chat", { includeStreaming: true })
			.find((m) => m.id === next)?.created_at,
	).toBe(run.assistantMessageCreatedAt)
	expect(next).toBeGreaterThan(incoming.id)
	emitRunText(run, "second response")
	finishRun(run, "done")
	expect(
		chatStore()
			.messages("chat")
			.map((message) => message.role),
	).toEqual(["assistant", "user", "assistant"])
	expect(chatStore().messages("chat")[0].content.parts).toEqual([{ type: "text", text: "first response" }])
})
it("isolates active runs by user and closes steering after completion", () => {
	run = createPersistentChatRun("chat")
	expect(getSteerableChatRun("chat")).toBe(run)
	expect(runWithUserContext("other", () => getChatRun(run!.id, "chat"))).toBeNull()
	finishRun(run, "done")
	expect(getSteerableChatRun("chat")).toBeNull()
})
it("supports ephemeral event replay without creating a conversation file", () => {
	const before = chatStore().list().length
	run = createEphemeralChatRun()
	emitRunText(run, "ephemeral response")
	finishRun(run, "done")
	const listener = vi.fn()
	subscribeChatRun(run, listener)
	expect(listener).toHaveBeenCalledWith({ type: "text", text: "ephemeral response" }, 0)
	expect(listener).toHaveBeenLastCalledWith(null, undefined)
	expect(chatStore().list()).toHaveLength(before)
})

it("does not broadcast unsaved content or leave an active guard when its destination disappears", () => {
	run = createPersistentChatRun("chat")
	const listener = vi.fn()
	subscribeChatRun(run, listener)
	chatStore().deleteMessage("chat", run.assistantMessageId)
	emitRunText(run, "Unsaved reply")
	expect(() => emitRunParts(run!, [])).toThrow(/destination/)
	expect(listener).not.toHaveBeenCalled()
	finishRun(run, "done")
	expect(run.status).toBe("error")
	expect(getChatRun(null, "chat")).toBeNull()
	expect(listener.mock.calls.some(([event]) => (event as { type: string } | null)?.type === "text")).toBe(false)
	expect(listener).toHaveBeenCalledWith(expect.objectContaining({ type: "error" }), expect.any(Number))
	expect(listener).toHaveBeenLastCalledWith(null, undefined)
})
