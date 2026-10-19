import { expect, it, vi } from "vitest"
import { ChatCompactor } from "./compaction-service"
import { readCompactRecord } from "./compact-view"
import { testChatFiles, fixtureSession, fixtureMessage } from "./file-test-support"
import { onChatArchiveChange } from "./file-store"
import { resolveChatCompaction } from "@clara/shared"

const stopped = (output = "Short.") => ({ output, finish_reason: "stop" })
it("discards in-flight output after settings change and prepares it with the new model and prompt", async () => {
	const files = testChatFiles()
	fixtureSession(files, "chat")
	fixtureMessage(files, "chat", "user", "Original detail. ".repeat(20))
	let settings = resolveChatCompaction()
	let release!: (value: ReturnType<typeof stopped>) => void
	const slm = vi
		.fn()
		.mockImplementationOnce(
			() =>
				new Promise((resolve) => {
					release = resolve
				}),
		)
		.mockResolvedValue(stopped())
	const queue = new ChatCompactor(
		{ slm },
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
	expect(slm).toHaveBeenLastCalledWith(
		expect.stringContaining("New prompt\n\n"),
		expect.any(AbortSignal),
		"new-model",
	)
	expect(readCompactRecord(files.directory, "chat", files.messages("chat")[0])?.methods).toEqual(["slm"])
	settings = { ...settings, prompt: "Another prompt" }
	queue.schedule(files, "chat")
	await queue.tick()
	expect(slm).toHaveBeenCalledTimes(3)
	await queue.stop()
})
it("prioritizes newly finalized messages over historical backfill and schedules them from canonical writes", async () => {
	const files = testChatFiles()
	fixtureSession(files, "old")
	fixtureMessage(files, "old", "user", "Historical text. ".repeat(15))
	fixtureSession(files, "new")
	const slm = vi.fn(() => Promise.resolve(stopped()))
	const queue = new ChatCompactor({ slm }, () => false)
	queue.schedule(files, "old", false)
	const unsubscribe = onChatArchiveChange((store, id) => queue.schedule(store, id))
	try {
		const id = fixtureMessage(files, "new", "assistant", "New text. ".repeat(20), 2, "streaming")
		files.updateMessage("new", id, (message) => {
			message.state = "final"
			message.finalized_at = 3
		})
		await queue.tick()
		expect(slm).toHaveBeenCalledWith(
			expect.stringContaining("New text. ".repeat(20)),
			expect.any(AbortSignal),
			"slm",
		)
		expect(readCompactRecord(files.directory, "old", files.messages("old")[0])).toBeNull()
	} finally {
		unsubscribe()
		await queue.stop()
	}
})
it("compacts finalized rows serially, skips streaming output, reuses completed records, and backfills after restart", async () => {
	const files = testChatFiles()
	fixtureSession(files, "chat")
	const first = fixtureMessage(files, "chat", "user", "A long message with detail. ".repeat(10))
	fixtureMessage(files, "chat", "assistant", "unfinished", 2, "streaming")
	const slm = vi.fn(() => Promise.resolve(stopped()))
	const queue = new ChatCompactor({ slm }, () => false)
	queue.schedule(files, "chat")
	await Promise.all([queue.tick(), queue.tick()])
	expect(slm).toHaveBeenCalledOnce()
	expect(readCompactRecord(files.directory, "chat", files.messages("chat")[0])?.messageId).toBe(first)
	await queue.stop()
	const restarted = new ChatCompactor({ slm }, () => false)
	restarted.schedule(files, "chat")
	await restarted.tick()
	expect(slm).toHaveBeenCalledOnce()
	await restarted.stop()
})

it.each(["edit", "delete"])("does not publish a late result after source %s", async (action) => {
	const files = testChatFiles()
	fixtureSession(files, "chat")
	const id = fixtureMessage(files, "chat", "user", "Long original text. ".repeat(10))
	let release!: (result: ReturnType<typeof stopped>) => void
	const queue = new ChatCompactor(
		{
			slm: () =>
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
	fixtureMessage(files, "chat", "user", "Long message. ".repeat(10))
	const busy = vi.fn(() => true)
	const slm = vi.fn(() => Promise.reject(new Error("unavailable")))
	const queue = new ChatCompactor({ slm }, busy)
	queue.schedule(files, "chat")
	await queue.tick(10)
	expect(slm).not.toHaveBeenCalled()
	busy.mockReturnValue(false)
	await queue.tick(10)
	await queue.tick(11)
	expect(slm).toHaveBeenCalledOnce()
	await queue.tick(300011)
	expect(slm).toHaveBeenCalledTimes(2)
	await queue.stop()
	const next = new ChatCompactor(
		{
			slm: (_text, signal) =>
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
