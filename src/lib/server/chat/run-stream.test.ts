import { afterEach, beforeEach, expect, it } from "vitest"
import {
	CHAT_STREAM_END_LINE,
	CHAT_STREAM_LIVENESS_HEADER,
	readChatStream,
	textContent,
} from "../../../../apps/clara-ui/src/browser/index.js"
import { chatStore } from "./file-store"
import { fixtureSession } from "./file-test-support"
import { createPersistentChatRun, emitRunText, finishRun, type ChatRun } from "./run-state"
import { streamChatRun } from "./run-stream"

let run: ChatRun
beforeEach(async () => {
	for (const chat of chatStore().list()) chatStore().delete(chat.metadata.id)
	fixtureSession(chatStore(), "chat")
	run = await createPersistentChatRun("chat")
})
afterEach(async () => {
	if (run.status === "running") await finishRun(run, "cancelled")
})

it("sends transport heartbeats during a quiet run and cancels subscriptions without stopping generation", async () => {
	const response = await streamChatRun(run),
		reader = response.body!.getReader()
	expect(response.headers.get(CHAT_STREAM_LIVENESS_HEADER)).toBe("1")
	expect(new TextDecoder().decode((await reader.read()).value)).toBe("\n")
	expect(new TextDecoder().decode((await reader.read()).value)).toBe("\n")
	expect(run.streamEvents).toEqual([])
	await reader.cancel()
	expect(run.status).toBe("running")
	expect(run.abort.signal.aborted).toBe(false)
	await emitRunText(run, "Still generating")
	await finishRun(run, "done")
	expect(chatStore().messages("chat")[0].content).toEqual(textContent("Still generating"))
}, 15_000)

it("replays only missing events and sends completion even for an already finished run", async () => {
	await emitRunText(run, "First")
	const first = await streamChatRun(run)
	await finishRun(run, "done")
	const wire = await first.text()
	expect(wire).toContain('"eventIndex":0')
	expect(wire).toContain(CHAT_STREAM_END_LINE)
	const resumed = await streamChatRun(run, 0)
	await expect(
		readChatStream(resumed.body!, {
			requireEndEvent: true,
			initialContent: textContent("First"),
			afterEventIndex: 0,
		}),
	).resolves.toEqual({ type: "message", content: textContent("First") })
})

it("uses structured events without protocol negotiation", async () => {
	const response = await streamChatRun(run)
	await emitRunText(run, "A reply")
	await finishRun(run, "done")
	expect(response.headers.get("Content-Type")).toContain("application/x-ndjson")
	await expect(readChatStream(response.body!, { requireEndEvent: true })).resolves.toEqual({
		type: "message",
		content: textContent("A reply"),
	})
})
