import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { CHAT_STREAM_END_LINE, CHAT_STREAM_LIVENESS_HEADER, readChatStream, textContent } from "@clara/shared"
import { chatStore } from "./file-store"
import { fixtureSession } from "./file-test-support"
import { createPersistentChatRun, emitRunText, finishRun, type ChatRun } from "./run-state"
import { streamChatRun } from "./run-stream"

let run: ChatRun
beforeEach(() => {
	for (const chat of chatStore().list()) chatStore().delete(chat.metadata.id)
	fixtureSession(chatStore(), "chat")
	run = createPersistentChatRun("chat")
})
afterEach(() => {
	if (run.status === "running") finishRun(run, "cancelled")
	vi.useRealTimers()
})

it("sends transport heartbeats during a quiet run and cancels subscriptions without stopping generation", async () => {
	vi.useFakeTimers()
	const response = streamChatRun(run),
		reader = response.body!.getReader()
	expect(response.headers.get(CHAT_STREAM_LIVENESS_HEADER)).toBe("1")
	expect(new TextDecoder().decode((await reader.read()).value)).toBe("\n")
	await vi.advanceTimersByTimeAsync(10_000)
	expect(new TextDecoder().decode((await reader.read()).value)).toBe("\n")
	expect(run.streamEvents).toEqual([])
	await reader.cancel()
	expect(run.listeners.size).toBe(0)
	expect(run.status).toBe("running")
	expect(run.abort.signal.aborted).toBe(false)
	expect(vi.getTimerCount()).toBe(0)
	emitRunText(run, "Still generating")
	finishRun(run, "done")
	expect(chatStore().messages("chat")[0].content).toEqual(textContent("Still generating"))
})

it("replays only missing events and sends completion even for an already finished run", async () => {
	emitRunText(run, "First")
	const first = streamChatRun(run)
	finishRun(run, "done")
	const wire = await first.text()
	expect(wire).toContain('"eventIndex":0')
	expect(wire).toContain(CHAT_STREAM_END_LINE)
	const resumed = streamChatRun(run, 0)
	await expect(
		readChatStream(resumed.body!, {
			requireEndEvent: true,
			initialContent: textContent("First"),
			afterEventIndex: 0,
		}),
	).resolves.toEqual({ type: "message", content: textContent("First") })
	expect(run.listeners.size).toBe(0)
})

it("uses structured events without protocol negotiation", async () => {
	const response = streamChatRun(run)
	emitRunText(run, "A reply")
	finishRun(run, "done")
	expect(response.headers.get("Content-Type")).toContain("application/x-ndjson")
	await expect(readChatStream(response.body!, { requireEndEvent: true })).resolves.toEqual({
		type: "message",
		content: textContent("A reply"),
	})
})
