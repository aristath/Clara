import { expect, it, vi } from "vitest"
import { ChatCompactor, startChatCompaction, stopChatCompaction, queueChatCompaction } from "./compaction-service"
import * as compaction from "./compaction"
import { readCompactRecord, writeCompactRecord } from "./compact-view"
import { testChatFiles, fixtureSession, fixtureMessage } from "./file-test-support"
import { createPersistentChatRun, emitRunText, finishRun, splitAssistantMessage } from "./run-state"
import { chatStore, onChatMessageFinalized } from "./file-store"
import { resolveChatCompaction } from "@clara/shared"

const stopped = (output = "Short.") => ({ output, finish_reason: "stop" })
it("prepares Clara then the user only after the whole response finishes, excluding later unanswered input", async () => {
	const files = chatStore("user-1")
	fixtureSession(files, "turn-timing")
	const user = "User message worth preparing. ".repeat(20)
	const reply = "Clara response worth preparing. ".repeat(20)
	const unanswered = "Next unanswered user message. ".repeat(20)
	const subconcious = vi.spyOn(compaction, "compactionSubconcious").mockResolvedValue(stopped())
	vi.useFakeTimers()
	startChatCompaction()
	try {
		fixtureMessage(files, "turn-timing", "user", user)
		queueChatCompaction(files, "turn-timing")
		await vi.advanceTimersByTimeAsync(2000)
		expect(subconcious).not.toHaveBeenCalled()
		const run = await createPersistentChatRun("turn-timing")
		await emitRunText(run, "Intermediate text. ".repeat(30))
		await splitAssistantMessage(run)
		queueChatCompaction(files, "turn-timing")
		await vi.advanceTimersByTimeAsync(2000)
		expect(subconcious).not.toHaveBeenCalled()
		await emitRunText(run, reply)
		await finishRun(run, "done")
		fixtureMessage(files, "turn-timing", "user", unanswered)
		await vi.advanceTimersByTimeAsync(4000)
		expect(subconcious.mock.calls.map(([prompt]) => prompt.split("\n\n").at(-1))).toEqual([
			reply,
			"Intermediate text. ".repeat(30),
			user,
		])
		const pending = files.messages("turn-timing").at(-1)!
		expect(readCompactRecord(files.directory, "turn-timing", pending)).toBeNull()
	} finally {
		await stopChatCompaction()
		files.delete("turn-timing")
		vi.useRealTimers()
		subconcious.mockRestore()
	}
})

it.each(["cancelled", "error"] as const)("does not activate compaction for a %s response", async (status) => {
	const files = chatStore("user-1")
	fixtureSession(files, "unfinished")
	const subconcious = vi.spyOn(compaction, "compactionSubconcious").mockResolvedValue(stopped())
	vi.useFakeTimers()
	startChatCompaction()
	try {
		fixtureMessage(files, "unfinished", "user", "Unanswered input. ".repeat(30))
		const run = await createPersistentChatRun("unfinished")
		await emitRunText(run, "Partial response. ".repeat(30))
		await finishRun(run, status)
		await vi.advanceTimersByTimeAsync(3000)
		expect(subconcious).not.toHaveBeenCalled()
	} finally {
		await stopChatCompaction()
		files.delete("unfinished")
		vi.useRealTimers()
		subconcious.mockRestore()
	}
})

it("skips short messages without inference or new records", async () => {
	const files = testChatFiles()
	fixtureSession(files, "short")
	fixtureMessage(files, "short", "user", "Hello!")
	fixtureMessage(files, "short", "assistant", "Good morning.")
	const subconcious = vi.fn(() => Promise.resolve(stopped()))
	const queue = new ChatCompactor({ subconcious }, () => false)
	queue.schedule(files, "short")
	await queue.tick()
	await queue.tick()
	for (const row of files.messages("short")) expect(readCompactRecord(files.directory, "short", row)).toBeNull()
	fixtureMessage(files, "short", "user", "Still waiting for a response. ".repeat(20))
	queue.schedule(files, "short")
	await queue.tick()
	await queue.stop()
	expect(subconcious).not.toHaveBeenCalled()
})

it("does no startup or periodic backfill, then prepares only the completed chat newest first and reuses valid summaries", async () => {
	const files = chatStore("user-1")
	fixtureSession(files, "dormant")
	fixtureMessage(files, "dormant", "user", "Dormant original. ".repeat(30))
	fixtureSession(files, "revisited")
	const saved = fixtureMessage(files, "revisited", "user", "Already prepared. ".repeat(30))
	fixtureMessage(files, "revisited", "assistant", "Older missing. ".repeat(30))
	fixtureMessage(files, "revisited", "user", "Newer missing. ".repeat(30))
	writeCompactRecord(
		files.directory,
		"revisited",
		await compaction.compactMessage(
			files.messages("revisited").find((m) => m.id === saved)!,
			{ subconcious: () => Promise.resolve(stopped()) },
			new AbortController().signal,
		),
	)
	vi.useFakeTimers()
	const subconcious = vi.spyOn(compaction, "compactionSubconcious").mockResolvedValue(stopped())
	try {
		startChatCompaction()
		await vi.advanceTimersByTimeAsync(61_000)
		expect(subconcious).not.toHaveBeenCalled()
		files.read("revisited")
		files.update("revisited", (chat) => {
			chat.metadata.name = "Renamed"
		})
		files.updateMessage("revisited", saved, (message) => {
			message.reaction = "heart"
		})
		await vi.advanceTimersByTimeAsync(61_000)
		expect(subconcious).not.toHaveBeenCalled()
		const run = await createPersistentChatRun("revisited")
		await emitRunText(run, "Newly sent. ".repeat(30))
		await finishRun(run, "done")
		await vi.advanceTimersByTimeAsync(5_000)
		expect(subconcious.mock.calls.map(([prompt]) => prompt.split("\n\n").at(-1))).toEqual([
			"Newly sent. ".repeat(30),
			"Newer missing. ".repeat(30),
			"Older missing. ".repeat(30),
		])
		expect(readCompactRecord(files.directory, "dormant", files.messages("dormant")[0])).toBeNull()
		await stopChatCompaction()
		subconcious.mockClear()
		startChatCompaction()
		await vi.advanceTimersByTimeAsync(61_000)
		expect(subconcious).not.toHaveBeenCalled()
	} finally {
		await stopChatCompaction()
		files.delete("dormant")
		files.delete("revisited")
		vi.useRealTimers()
		subconcious.mockRestore()
	}
})

it("notifies activation for finalized messages, excluding streaming chunks and archive maintenance", () => {
	const files = testChatFiles()
	fixtureSession(files, "chat")
	const existing = fixtureMessage(files, "chat", "user", "Stored message")
	const changed = vi.fn()
	const unsubscribe = onChatMessageFinalized(changed)
	try {
		fixtureSession(files, "empty")
		files.update("chat", (chat) => {
			chat.metadata.name = "New name"
		})
		files.updateMessage("chat", existing, (message) => {
			message.reaction = "heart"
		})
		const streaming = fixtureMessage(files, "chat", "assistant", "Initial", 2, "streaming")
		files.updateMessage("chat", streaming, (message) => {
			message.content.parts = [{ type: "text", text: "More output" }]
		})
		expect(changed).not.toHaveBeenCalled()
		files.updateMessage("chat", streaming, (message) => {
			message.state = "final"
		})
		expect(changed).toHaveBeenCalledExactlyOnceWith(files, "chat")
		fixtureMessage(files, "chat", "user", "Sent message")
		expect(changed).toHaveBeenCalledTimes(2)
		files.deleteMessage("chat", existing)
		files.delete("chat")
		expect(changed).toHaveBeenCalledTimes(2)
	} finally {
		unsubscribe()
	}
})
it("discards in-flight output after settings change and prepares it with the new model and prompt", async () => {
	const files = testChatFiles()
	fixtureSession(files, "chat")
	fixtureMessage(files, "chat", "assistant", "Original detail. ".repeat(30))
	let settings = resolveChatCompaction()
	let release!: (value: ReturnType<typeof stopped>) => void
	const subconcious = vi
		.fn()
		.mockImplementationOnce(
			() =>
				new Promise((resolve) => {
					release = resolve
				}),
		)
		.mockResolvedValue(stopped())
	const queue = new ChatCompactor(
		{ subconcious },
		() => false,
		() => settings,
	)
	queue.schedule(files, "chat")
	const running = queue.tick()
	settings = { ...settings, model: "new-model", prompt: "New prompt" }
	release(stopped())
	await running
	expect(readCompactRecord(files.directory, "chat", files.messages("chat")[0])).toBeNull()
	await queue.tick()
	expect(subconcious).toHaveBeenLastCalledWith(
		expect.stringContaining("New prompt\n\n"),
		expect.any(AbortSignal),
		"new-model",
	)
	expect(readCompactRecord(files.directory, "chat", files.messages("chat")[0])?.methods).toEqual(["subconcious"])
	settings = { ...settings, prompt: "Another prompt" }
	queue.schedule(files, "chat")
	await queue.tick()
	expect(subconcious).toHaveBeenCalledTimes(3)
	await queue.stop()
})
it("prioritizes a completed response over an explicitly opened chat", async () => {
	const files = testChatFiles()
	fixtureSession(files, "old")
	fixtureMessage(files, "old", "assistant", "Historical text. ".repeat(30))
	fixtureSession(files, "new")
	const subconcious = vi.fn(() => Promise.resolve(stopped()))
	const queue = new ChatCompactor({ subconcious }, () => false)
	queue.schedule(files, "old", false)
	fixtureMessage(files, "new", "assistant", "New text. ".repeat(30))
	queue.schedule(files, "new")
	await queue.tick()
	expect(subconcious).toHaveBeenCalledWith(
		expect.stringContaining("New text. ".repeat(30)),
		expect.any(AbortSignal),
		"subconcious",
	)
	expect(readCompactRecord(files.directory, "old", files.messages("old")[0])).toBeNull()
	await queue.stop()
})

it("compacts finalized rows serially, skips streaming output, reuses completed records, and reuses prepared records when the chat is scheduled again", async () => {
	const files = testChatFiles()
	fixtureSession(files, "chat")
	const first = fixtureMessage(files, "chat", "assistant", "A long message with detail. ".repeat(30))
	fixtureMessage(files, "chat", "assistant", "unfinished", 2, "streaming")
	const subconcious = vi.fn(() => Promise.resolve(stopped()))
	const queue = new ChatCompactor({ subconcious }, () => false)
	queue.schedule(files, "chat")
	await Promise.all([queue.tick(), queue.tick()])
	expect(subconcious).toHaveBeenCalledOnce()
	expect(readCompactRecord(files.directory, "chat", files.messages("chat")[0])?.messageId).toBe(first)
	await queue.stop()
	const restarted = new ChatCompactor({ subconcious }, () => false)
	restarted.schedule(files, "chat")
	await restarted.tick()
	expect(subconcious).toHaveBeenCalledOnce()
	await restarted.stop()
})

it.each(["edit", "delete"])("does not publish a late result after source %s", async (action) => {
	const files = testChatFiles()
	fixtureSession(files, "chat")
	const id = fixtureMessage(files, "chat", "assistant", "Long original text. ".repeat(30))
	let release!: (result: ReturnType<typeof stopped>) => void
	const queue = new ChatCompactor(
		{
			subconcious: () =>
				new Promise((resolve) => {
					release = resolve
				}),
		},
		() => false,
	)
	queue.schedule(files, "chat")
	const running = queue.tick()
	if (action === "edit")
		files.updateMessage("chat", id, (m) => {
			m.content.parts = [{ type: "text", text: "Edited original" }]
		})
	else files.delete("chat")
	release(stopped())
	await running
	if (action === "edit") expect(readCompactRecord(files.directory, "chat", files.messages("chat")[0])).toBeNull()
	else expect(files.read("chat")).toBeNull()
	await queue.stop()
})

it("waits for foreground work, retries transient failures after cooldown, and cancels active inference on shutdown", async () => {
	const files = testChatFiles()
	fixtureSession(files, "chat")
	fixtureMessage(files, "chat", "assistant", "Long message. ".repeat(30))
	const busy = vi.fn(() => true)
	const subconcious = vi.fn(() => Promise.reject(new Error("unavailable")))
	const queue = new ChatCompactor({ subconcious }, busy)
	queue.schedule(files, "chat")
	await queue.tick(10)
	expect(subconcious).not.toHaveBeenCalled()
	busy.mockReturnValue(false)
	await queue.tick(10)
	await queue.tick(11)
	expect(subconcious).toHaveBeenCalledOnce()
	await queue.tick(300011)
	expect(subconcious).toHaveBeenCalledTimes(2)
	await queue.stop()
	const next = new ChatCompactor(
		{
			subconcious: (_text, signal) =>
				new Promise((_resolve, reject) => {
					signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true })
				}),
		},
		() => false,
	)
	next.schedule(files, "chat")
	const tick = next.tick(600012)
	await next.stop()
	await tick
})

it("queues only an explicitly opened chat, newest first, and reuses valid records on repeated opens", async () => {
	const files = chatStore("user-1")
	fixtureSession(files, "opened-chat")
	fixtureSession(files, "unopened-chat")
	fixtureMessage(files, "unopened-chat", "user", "Leave this chat dormant. ".repeat(30))
	fixtureMessage(files, "opened-chat", "user", "Older opened message. ".repeat(30))
	fixtureMessage(files, "opened-chat", "assistant", "Newer opened message. ".repeat(30))
	vi.useFakeTimers()
	const subconcious = vi.spyOn(compaction, "compactionSubconcious").mockResolvedValue(stopped())
	try {
		startChatCompaction()
		await vi.advanceTimersByTimeAsync(2000)
		expect(subconcious).not.toHaveBeenCalled()
		expect(queueChatCompaction(files, "opened-chat")).toBe(true)
		expect(queueChatCompaction(files, "opened-chat")).toBe(true)
		await vi.advanceTimersByTimeAsync(4000)
		expect(subconcious.mock.calls.map(([prompt]) => prompt.split("\n\n").at(-1))).toEqual([
			"Newer opened message. ".repeat(30),
			"Older opened message. ".repeat(30),
		])
		expect(readCompactRecord(files.directory, "unopened-chat", files.messages("unopened-chat")[0])).toBeNull()
		queueChatCompaction(files, "opened-chat")
		await vi.advanceTimersByTimeAsync(2000)
		expect(subconcious).toHaveBeenCalledTimes(2)
		await stopChatCompaction()
		expect(queueChatCompaction(files, "opened-chat")).toBe(false)
	} finally {
		await stopChatCompaction()
		files.delete("opened-chat")
		files.delete("unopened-chat")
		vi.useRealTimers()
		vi.unstubAllEnvs()
		subconcious.mockRestore()
	}
})

it("admits foreground compaction while the private inner stream is active", async () => {
	const { beginAgentWork } = await import("../core/agent-busy")
	const files = testChatFiles()
	fixtureSession(files, "foreground-during-inner")
	fixtureMessage(files, "foreground-during-inner", "assistant", "A conversation worth compacting. ".repeat(30))
	const subconcious = vi.fn(() => Promise.resolve(stopped()))
	const compactor = new ChatCompactor({ subconcious })
	const release = beginAgentWork("inner", "ongoing-private-thought")
	try {
		compactor.schedule(files, "foreground-during-inner")
		await compactor.tick()
		expect(subconcious).toHaveBeenCalledOnce()
	} finally {
		release()
		await compactor.stop()
	}
})
